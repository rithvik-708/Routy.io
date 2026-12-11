/**
 * Derived, non-sensitive request features. Only counts and booleans: these are the
 * only request-derived values the routing layer persists. Raw text never leaves
 * the extractor.
 */
export interface TokenEstimate {
  value: number;
  /** Always a heuristic: Routy's models use different tokenizers. Never an exact count. */
  method: "heuristic_chars_per_token";
  charsPerToken: number;
}

export interface RequestFeatures {
  // A. Size
  messageCount: number;
  totalChars: number;
  estimatedInputTokens: TokenEstimate;
  /**
   * Estimated tokens of the conversation itself: user, assistant and tool messages. Tool
   * schemas never count, and on a request that carries tools (an agent) neither does the
   * system prompt: that is the agent's own harness (OpenCode's is about 17K tokens with its
   * tool schemas), the same on every task. Without tools a system message may hold the
   * document to work on, so it counts. Drives long_context and the input-size complexity
   * terms (R-42); estimatedInputTokens (cost, latency, context window) still counts all.
   */
  conversationTokens: number;
  systemChars: number;
  userChars: number;
  assistantChars: number;
  toolResultChars: number;
  lastUserChars: number;
  toolDefinitionCount: number;
  toolSchemaChars: number;
  imageCount: number;

  // B. Context
  userTurns: number;
  hasHistory: boolean;
  hasToolOutputs: boolean;
  containsCode: boolean;
  codeBlockCount: number;
  longContext: boolean;
  containsStructuredData: boolean;

  // C. Tools
  toolsAvailable: boolean;
  toolCallRequired: boolean;
  priorToolCalls: number;
  lastAssistantHasToolCalls: boolean;
  /** The latest message is a tool result (an agent loop continuing). */
  continuingAgentLoop: boolean;

  // D. Task characteristics (from the latest user turn)
  containsMath: boolean;
  structuredOutputRequired: boolean;
  reasoningInstructions: boolean;
  subtaskCount: number;
  multipleSubtasks: boolean;
  fileReferences: boolean;
  debuggingInstructions: boolean;
  /** Asks for a repair (fix, patch, make the tests pass), not only to find or explain a problem. */
  fixRequested: boolean;
  codeGenerationIntent: boolean;
  codeReviewIntent: boolean;
  summarizationIntent: boolean;
  extractionIntent: boolean;
  generalReasoningIntent: boolean;
  advancedTopic: boolean;
  questionForm: boolean;
  /** Explore or analyse an existing codebase and report, rather than change it. */
  explorationIntent: boolean;
  /** Explicitly forbids changing the code ("do not modify the source files"). */
  noCodeChange: boolean;
  /** The response must follow an exact format ("only a JSON object", "exactly these keys"). */
  strictOutputFormat: boolean;
  shortRequest: boolean;

  /**
   * The latest tool results (since the last assistant message that called tools) report
   * failing tests: what the agent reads says the task is not done yet (R-41).
   */
  toolOutputFailingTests: boolean;
  /**
   * The instruction names a document (README.md, SPEC.md, ...) and a tool result of a call
   * naming it is in the conversation: the agent has read the spec the prompt points at (R-50).
   */
  referencedSpecRead: boolean;
  /** That spec mentions advanced engineering topics (the advancedTopic signal, read from the spec). */
  referencedSpecAdvancedTopic: boolean;
  /**
   * The latest user message was a bare continuation ("continue"), so the task signals were
   * read from the first user message instead (R-41).
   */
  taskFromFirstUserMessage: boolean;

  /** True when pattern scanning saw only part of the text (head + tail). */
  scanTruncated: boolean;
}
