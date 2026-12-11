import type { RequestFeatures } from "../features/feature.types.js";
import type { RoutingConfig } from "../routing.config.js";
import type { ComplexityLevel, ComplexityResult } from "../routing.types.js";

/**
 * Transparent heuristic complexity score, every contribution reported in `reasons`.
 * Weights and level thresholds come from the routing config. Independent of models
 * and providers.
 *
 * Signals that describe the same thing are not added up (issue #7: almost every task
 * scored high or very_high because they were):
 * - task kind (code generation, debugging, review, analysis, reasoning instructions,
 *   mathematics): only the strongest one counts. A review that mentions a bug and asks for
 *   an explanation is one task, not three.
 * - working context (code in the request, file references, tools offered): only the
 *   strongest one counts. They describe where the task happens (an agent in a repository
 *   always has tools and file paths), not how hard it is.
 * Everything else (advanced topic, subtasks, prior tool calls, structured output, input
 * size) adds. Input size is the conversation's (features.conversationTokens): an agent's
 * system prompt and tool schemas are the same on every task and say nothing about it (R-42).
 */
export function estimateComplexity(f: RequestFeatures, cfg: RoutingConfig["complexity"]): ComplexityResult {
  const w = cfg.weights;
  const reasons: string[] = [];
  let score = 0;
  const add = (amount: number, reason: string) => {
    if (amount <= 0) return;
    score += amount;
    reasons.push(`${reason} (+${round2(amount)})`);
  };

  /** Adds only the strongest present signal of a group, and says which ones it subsumed. */
  const strongest = (group: string, items: Array<[present: boolean, weight: number, label: string]>) => {
    const present = items.filter(([p, wt]) => p && wt > 0).sort((a, b) => b[1] - a[1]);
    if (present.length === 0) return;
    const [, weight, label] = present[0]!;
    const others = present.slice(1).map(([, , l]) => l);
    add(weight, others.length ? `${label}; strongest ${group} signal, also: ${others.join(", ")}` : label);
  };

  strongest("task-kind", [
    [f.codeGenerationIntent, w.codeGeneration, "code generation requested"],
    [f.debuggingInstructions, w.debugging, "debugging instructions"],
    [f.codeReviewIntent, w.codeReview, "code review requested"],
    [f.generalReasoningIntent, w.generalReasoning, "explanation/analysis requested"],
    [f.reasoningInstructions, w.reasoningInstructions, "explicit reasoning instructions"],
    [f.containsMath, w.mathematics, "mathematical content"],
  ]);
  strongest("working-context", [
    [f.containsCode, w.containsCode, "code in context"],
    [f.fileReferences, w.fileReferences, "references files"],
    [f.toolsAvailable, w.toolsAvailable, `${f.toolDefinitionCount} tools available`],
  ]);
  if (f.advancedTopic) add(w.advancedTopic, "advanced engineering topic");
  // The same signal from the spec the prompt points at, once the agent has read it (R-50).
  else if (f.referencedSpecAdvancedTopic) add(w.advancedTopic, "advanced engineering topic (in the referenced spec the agent read)");
  if (f.subtaskCount > 1) add(Math.min(w.maxSubtaskContribution, (f.subtaskCount - 1) * w.perExtraSubtask), `${f.subtaskCount} subtasks`);
  // Off by default (weight 0, R-50): every agent turn after the first has prior tool calls.
  if (f.priorToolCalls > 0) add(w.priorToolCalls, `${f.priorToolCalls} prior tool calls`);
  // What the agent reads, not how the request is worded: a spec counts through the
  // conversation size below, a failing test run here (R-41).
  if (f.toolOutputFailingTests) add(w.toolOutputFailingTests, "tool output reports failing tests");
  if (f.structuredOutputRequired) add(w.structuredOutput, "structured output constraint");
  const tokens = f.conversationTokens;
  if (tokens > 32_000) add(w.inputOver32kTokens, "conversation > 32k estimated tokens");
  else if (tokens > 8_000) add(w.inputOver8kTokens, "conversation > 8k estimated tokens");
  else if (tokens > 2_000) add(w.inputOver2kTokens, "conversation > 2k estimated tokens");

  const t = cfg.thresholds;
  const level: ComplexityLevel = score >= t.very_high ? "very_high" : score >= t.high ? "high" : score >= t.medium ? "medium" : "low";
  if (reasons.length === 0) reasons.push("no complexity signals");

  // Heuristic confidence: how far the score sits from the nearest level boundary.
  const distance = Math.min(...[t.medium, t.high, t.very_high].map((b) => Math.abs(score - b)));
  const confidence = round2(Math.min(1, 0.5 + distance / 3));
  return { level, score: round2(score), confidence, confidenceKind: "heuristic", reasons };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
