import type { RequestFeatures } from "../features/feature.types.js";
import { TASK_CATEGORIES, type ClassificationResult, type TaskCategory } from "../routing.types.js";

/**
 * Deterministic multi-signal task classifier.
 *
 * Each rule adds weight to one category when its signal is present. Categories
 * are never decided by a single keyword alone where a stronger combination exists
 * (e.g. debugging = failure language + code or file context). The resulting
 * confidence is a heuristic margin score, NOT a calibrated probability: it has not
 * been fitted against labelled data.
 */
interface Rule {
  category: TaskCategory;
  signal: string;
  weight: number;
  when: (f: RequestFeatures) => boolean;
}

const codeContext = (f: RequestFeatures) => f.containsCode || f.fileReferences;

export const CLASSIFIER_RULES: readonly Rule[] = [
  // Debugging: failure language, stronger with code/file context.
  { category: "code_debugging", signal: "debugging_language", weight: 1.5, when: (f) => f.debuggingInstructions },
  { category: "code_debugging", signal: "debugging_with_code_context", weight: 2.0, when: (f) => f.debuggingInstructions && codeContext(f) },
  // Generation: build/implement verbs + software nouns.
  { category: "code_generation", signal: "code_generation_intent", weight: 3.0, when: (f) => f.codeGenerationIntent },
  { category: "code_generation", signal: "generation_with_files", weight: 0.5, when: (f) => f.codeGenerationIntent && f.fileReferences },
  // Review. Asked to review (find, explain) rather than to fix: a bug mentioned in a review
  // request is what to look for, not a repair to make.
  { category: "code_review", signal: "review_language", weight: 2.0, when: (f) => f.codeReviewIntent },
  { category: "code_review", signal: "review_with_code", weight: 1.5, when: (f) => f.codeReviewIntent && f.containsCode },
  { category: "code_review", signal: "review_without_fix", weight: 1.0, when: (f) => f.codeReviewIntent && !f.fixRequested },
  // Code present without a more specific intent counts towards code generation (producing or
  // changing code), with less weight than any explicit intent. There is no separate generic
  // "coding" category any more: it overlapped every code category (issue #7).
  { category: "code_generation", signal: "contains_code", weight: 1.25, when: (f) => f.containsCode },
  { category: "code_generation", signal: "file_references", weight: 0.5, when: (f) => f.fileReferences },
  // Mathematics.
  { category: "mathematics", signal: "math_notation_or_terms", weight: 3.0, when: (f) => f.containsMath },
  { category: "mathematics", signal: "math_with_reasoning_request", weight: 0.5, when: (f) => f.containsMath && f.reasoningInstructions },
  // Summarization / extraction.
  { category: "summarization", signal: "summarization_language", weight: 3.0, when: (f) => f.summarizationIntent },
  { category: "summarization", signal: "summarize_long_input", weight: 1.0, when: (f) => f.summarizationIntent && f.lastUserChars > 2_000 },
  { category: "data_extraction", signal: "extraction_language", weight: 2.5, when: (f) => f.extractionIntent },
  { category: "data_extraction", signal: "structured_data_input", weight: 1.0, when: (f) => f.extractionIntent && f.containsStructuredData },
  // Structured output.
  { category: "structured_output", signal: "structured_output_required", weight: 2.5, when: (f) => f.structuredOutputRequired },
  { category: "structured_output", signal: "strict_output_format", weight: 1.0, when: (f) => f.strictOutputFormat },
  // Tool orchestration: tools available plus an agent loop or a required call.
  { category: "tool_orchestration", signal: "tools_available", weight: 1.0, when: (f) => f.toolsAvailable },
  { category: "tool_orchestration", signal: "tool_call_required", weight: 1.5, when: (f) => f.toolCallRequired },
  { category: "tool_orchestration", signal: "agent_loop_in_progress", weight: 2.0, when: (f) => f.toolsAvailable && (f.continuingAgentLoop || f.priorToolCalls > 0) },
  { category: "tool_orchestration", signal: "many_tools", weight: 0.5, when: (f) => f.toolDefinitionCount >= 5 },
  // Agent work that explores or analyses a codebase and reports, rather than changing code.
  { category: "tool_orchestration", signal: "tool_exploration_task", weight: 2.5, when: (f) => f.toolsAvailable && f.explorationIntent },
  { category: "tool_orchestration", signal: "read_only_agent_task", weight: 1.0, when: (f) => f.toolsAvailable && f.noCodeChange && !f.codeGenerationIntent },
  // Long context.
  { category: "long_context", signal: "long_context_input", weight: 2.5, when: (f) => f.longContext },
  // General reasoning.
  { category: "general_reasoning", signal: "reasoning_language", weight: 2.0, when: (f) => f.generalReasoningIntent },
  { category: "general_reasoning", signal: "reasoning_instructions", weight: 1.0, when: (f) => f.reasoningInstructions },
  // Simple QA: a short question without code, math or tools.
  {
    category: "simple_qa",
    signal: "short_plain_question",
    weight: 2.5,
    when: (f) => f.shortRequest && f.questionForm && !f.containsCode && !f.containsMath && !f.toolsAvailable && f.subtaskCount <= 1,
  },
  // The same short question asked inside an agent (tools offered, nothing done yet): the tools
  // say where it was asked, not what it needs (R-42). Outweighs tools_available + many_tools.
  {
    category: "simple_qa",
    signal: "short_question_in_agent",
    weight: 2.0,
    when: (f) =>
      f.shortRequest &&
      f.questionForm &&
      f.toolsAvailable &&
      f.priorToolCalls === 0 &&
      !f.continuingAgentLoop &&
      !f.containsCode &&
      !f.containsMath &&
      !f.fileReferences &&
      !f.codeGenerationIntent &&
      !f.debuggingInstructions &&
      !f.explorationIntent &&
      f.subtaskCount <= 1,
  },
  {
    category: "simple_qa",
    signal: "short_plain_request",
    weight: 1.0,
    when: (f) => f.shortRequest && !f.containsCode && !f.toolsAvailable && !f.hasHistory,
  },
];

/** Secondary categories must reach this share of the top score. */
const SECONDARY_SHARE = 0.5;
/** Top score at which the "strength" half of the confidence saturates. */
const STRENGTH_SATURATION = 5;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function classifyTask(f: RequestFeatures): ClassificationResult {
  const scores: Partial<Record<TaskCategory, number>> = {};
  const signals: string[] = [];
  for (const rule of CLASSIFIER_RULES) {
    if (!rule.when(f)) continue;
    scores[rule.category] = (scores[rule.category] ?? 0) + rule.weight;
    signals.push(rule.signal);
  }
  // Fixed category order makes ties deterministic.
  const ranked = TASK_CATEGORIES.filter((c) => (scores[c] ?? 0) > 0).sort((a, b) => (scores[b] ?? 0) - (scores[a] ?? 0));
  if (ranked.length === 0) {
    return { primaryCategory: "unknown", secondaryCategories: [], confidence: 0, confidenceKind: "heuristic", signals, scores };
  }
  const top = scores[ranked[0]!]!;
  const second = ranked[1] ? scores[ranked[1]]! : 0;
  const margin = (top - second) / top;
  const strength = Math.min(1, top / STRENGTH_SATURATION);
  return {
    primaryCategory: ranked[0]!,
    secondaryCategories: ranked.slice(1).filter((c) => scores[c]! >= top * SECONDARY_SHARE),
    confidence: round3(0.5 * margin + 0.5 * strength),
    confidenceKind: "heuristic",
    signals,
    scores,
  };
}
