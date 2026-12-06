import type { RequestFeatures } from "../features/feature.types.js";
import type { RoutingConfig } from "../routing.config.js";
import type { ComplexityLevel, ComplexityResult } from "../routing.types.js";

/**
 * Transparent heuristic complexity score: a weighted sum of signal contributions,
 * every one reported in `reasons`. Weights and level thresholds come from the
 * routing config. Independent of models and providers.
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

  if (f.codeGenerationIntent) add(w.codeGeneration, "code generation requested");
  if (f.containsCode) add(w.containsCode, "code in context");
  if (f.debuggingInstructions) add(w.debugging, "debugging instructions");
  if (f.codeReviewIntent) add(w.codeReview, "code review requested");
  if (f.advancedTopic) add(w.advancedTopic, "advanced engineering topic");
  if (f.generalReasoningIntent) add(w.generalReasoning, "explanation/analysis requested");
  if (f.reasoningInstructions) add(w.reasoningInstructions, "explicit reasoning instructions");
  if (f.containsMath) add(w.mathematics, "mathematical content");
  if (f.subtaskCount > 1) add(Math.min(w.maxSubtaskContribution, (f.subtaskCount - 1) * w.perExtraSubtask), `${f.subtaskCount} subtasks`);
  if (f.toolsAvailable) add(w.toolsAvailable, `${f.toolDefinitionCount} tools available`);
  if (f.priorToolCalls > 0) add(w.priorToolCalls, `${f.priorToolCalls} prior tool calls`);
  if (f.structuredOutputRequired) add(w.structuredOutput, "structured output constraint");
  if (f.fileReferences) add(w.fileReferences, "references files");
  const tokens = f.estimatedInputTokens.value;
  if (tokens > 32_000) add(w.inputOver32kTokens, "input > 32k estimated tokens");
  else if (tokens > 8_000) add(w.inputOver8kTokens, "input > 8k estimated tokens");
  else if (tokens > 2_000) add(w.inputOver2kTokens, "input > 2k estimated tokens");

  const t = cfg.thresholds;
  const level: ComplexityLevel = score >= t.very_high ? "very_high" : score >= t.high ? "high" : score >= t.medium ? "medium" : "low";
  if (reasons.length === 0) reasons.push("no complexity signals");

  // Heuristic confidence: how far the score sits from the nearest level boundary.
  const distance = Math.min(...[t.medium, t.high, t.very_high].map((b) => Math.abs(score - b)));
  const confidence = round2(Math.min(1, 0.5 + distance / 3));
  return { level, score: round2(score), confidence, confidenceKind: "heuristic", reasons };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
