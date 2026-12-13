import type { RoutingConfig } from "../routing.config.js";
import type { RoutingRequest } from "../routing.types.js";
import { analyzeContext } from "./context-analyzer.js";
import type { RequestFeatures } from "./feature.types.js";
import {
  analyzeTaskText,
  detectCode,
  instructionText,
  isContinuation,
  looksStructuredData,
  mentionsAdvancedTopic,
  referencedDocuments,
  reportsFailingTests,
  scanSlice,
  textOf,
} from "./message-analyzer.js";
import { analyzeTools } from "./tool-analyzer.js";

/** Per-message overhead in the token heuristic (role markers etc.). */
const TOKENS_PER_MESSAGE = 4;
/** Latest tool results scanned for test failures. */
const MAX_TOOL_RESULTS_SCANNED = 8;

/**
 * Deterministic, in-memory feature extraction. No network calls, no LLM calls.
 * Work is bounded: pattern signals scan at most `maxScanCharsPerMessage` per
 * message and `maxScanCharsTotal` overall; size totals always count everything.
 */
export function extractFeatures(req: RoutingRequest, cfg: RoutingConfig["features"]): RequestFeatures {
  const ctx = analyzeContext(req.messages);
  const tools = analyzeTools(req.messages, req.tools, req.toolChoice);

  // Context-wide scan (code / structured data anywhere in the conversation), newest first.
  let budget = cfg.maxScanCharsTotal;
  let truncated = false;
  let codeBlockCount = 0;
  let containsCode = false;
  let containsStructuredData = false;
  for (let i = req.messages.length - 1; i >= 0 && budget > 0; i--) {
    const m = req.messages[i]!;
    if (m.role === "system") continue; // agent system prompts describe tools; not the task
    const full = textOf(m.content);
    if (!full) continue;
    const slice = scanSlice(full, Math.min(cfg.maxScanCharsPerMessage, budget));
    truncated ||= slice.truncated;
    budget -= slice.text.length;
    const code = detectCode(slice.text);
    codeBlockCount += code.codeBlockCount;
    containsCode ||= code.containsCode;
    containsStructuredData ||= looksStructuredData(slice.text);
  }
  if (budget <= 0) truncated = true;

  // What the agent just read: the tool results after the last assistant message (bounded).
  let toolOutputFailingTests = false;
  for (let i = req.messages.length - 1, seen = 0; i >= 0 && seen < MAX_TOOL_RESULTS_SCANNED; i--) {
    const m = req.messages[i]!;
    if (m.role !== "tool") break;
    seen++;
    if (reportsFailingTests(scanSlice(textOf(m.content), cfg.maxScanCharsPerMessage).text)) {
      toolOutputFailingTests = true;
      break;
    }
  }

  // Intent comes from the instruction, not from data pasted alongside it. A bare "continue"
  // has no task of its own: the task is still the one the conversation started with.
  const taskFromFirstUserMessage = ctx.userTurns > 1 && isContinuation(ctx.lastUserText);
  const task = scanSlice(instructionText(taskFromFirstUserMessage ? ctx.firstUserText : ctx.lastUserText), cfg.maxScanCharsPerMessage);
  truncated ||= task.truncated;
  const t = analyzeTaskText(task.text);

  // R-50: a short prompt that points at a spec ("Implement src/scheduler.js according to the
  // specification in README.md") has the task in the spec, which the agent reads with a tool.
  // Once it has, the spec's text counts for the advanced-topic signal as if it had been pasted
  // into the prompt. Only tool results of calls whose arguments name a referenced document.
  const docs = referencedDocuments(task.text);
  let specRead = false;
  let specAdvancedTopic = false;
  if (docs.length > 0) {
    const callIds = new Set<string>();
    for (const m of req.messages) {
      if (m.role !== "assistant" || !m.toolCalls) continue;
      for (const c of m.toolCalls) {
        const args = c.function.arguments.slice(0, 2_000).toLowerCase();
        if (docs.some((d) => args.includes(d))) callIds.add(c.id);
      }
    }
    for (const m of req.messages) {
      if (m.role !== "tool" || !callIds.has(m.toolCallId)) continue;
      specRead = true;
      if (mentionsAdvancedTopic(scanSlice(textOf(m.content), cfg.maxScanCharsPerMessage).text)) {
        specAdvancedTopic = true;
        break;
      }
    }
  }

  const inputChars = ctx.totalChars + tools.toolSchemaChars;
  const estimatedTokens = Math.ceil(inputChars / cfg.charsPerToken) + TOKENS_PER_MESSAGE * ctx.messageCount;
  // R-42: an agent's system prompt and tool schemas are its harness, not the task.
  const harnessSystem = tools.toolDefinitionCount > 0;
  const conversationChars = ctx.totalChars - (harnessSystem ? ctx.systemChars : 0);
  const conversationMessages = ctx.messageCount - (harnessSystem ? ctx.systemMessages : 0);
  const conversationTokens = Math.ceil(conversationChars / cfg.charsPerToken) + TOKENS_PER_MESSAGE * conversationMessages;
  const structuredOutputRequired =
    t.structuredOutputRequired || req.responseFormat === "json_object" || req.responseFormat === "json_schema";

  return {
    messageCount: ctx.messageCount,
    totalChars: ctx.totalChars,
    estimatedInputTokens: { value: estimatedTokens, method: "heuristic_chars_per_token", charsPerToken: cfg.charsPerToken },
    conversationTokens,
    systemChars: ctx.systemChars,
    userChars: ctx.userChars,
    assistantChars: ctx.assistantChars,
    toolResultChars: ctx.toolResultChars,
    lastUserChars: ctx.lastUserChars,
    toolDefinitionCount: tools.toolDefinitionCount,
    toolSchemaChars: tools.toolSchemaChars,
    imageCount: ctx.imageCount,

    userTurns: ctx.userTurns,
    hasHistory: ctx.hasHistory,
    hasToolOutputs: ctx.hasToolOutputs,
    containsCode,
    codeBlockCount,
    longContext: conversationTokens >= cfg.longContextTokens,
    containsStructuredData,

    toolsAvailable: tools.toolsAvailable,
    toolCallRequired: tools.toolCallRequired,
    priorToolCalls: tools.priorToolCalls,
    lastAssistantHasToolCalls: tools.lastAssistantHasToolCalls,
    continuingAgentLoop: tools.continuingAgentLoop,

    containsMath: t.containsMath,
    structuredOutputRequired,
    reasoningInstructions: t.reasoningInstructions,
    subtaskCount: t.subtaskCount,
    multipleSubtasks: t.subtaskCount > 1,
    fileReferences: t.fileReferences,
    debuggingInstructions: t.debuggingInstructions,
    fixRequested: t.fixRequested,
    codeGenerationIntent: t.codeGenerationIntent,
    codeReviewIntent: t.codeReviewIntent,
    summarizationIntent: t.summarizationIntent,
    extractionIntent: t.extractionIntent,
    generalReasoningIntent: t.generalReasoningIntent,
    advancedTopic: t.advancedTopic,
    questionForm: t.questionForm,
    explorationIntent: t.explorationIntent,
    noCodeChange: t.noCodeChange,
    strictOutputFormat: t.strictOutputFormat,
    shortRequest: ctx.lastUserChars > 0 && ctx.lastUserChars <= 200,

    toolOutputFailingTests,
    referencedSpecRead: specRead,
    referencedSpecAdvancedTopic: specAdvancedTopic,
    taskFromFirstUserMessage,
    scanTruncated: truncated,
  };
}
