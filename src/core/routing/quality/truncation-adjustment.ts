import type { QualityEstimate, TaskCategory } from "../routing.types.js";
import { outputKey, unusableRate, type RoutingStatsSnapshot, type TruncationStats } from "../stats/routing-stats.js";

/**
 * Scales a quality estimate by (1 - unusable rate) of the model's recent agent turns: replies
 * cut off at the token limit, and tool calls written as text (R-54). Neither is a usable
 * answer, so a model that often produces one is, for routing purposes, that much less likely
 * to produce a usable one.
 *
 * Rate used, with explicit backoff:
 *   1. the model's rate for the request's task category, if it has >= minSamples samples
 *   2. the model's overall rate, if it has >= minSamples samples
 *   3. none: the estimate is returned unchanged (no evidence, no penalty)
 *
 * A rate of 0 still records the adjustment, so decisions show that it was checked.
 */
export function applyTruncationAdjustment(
  estimate: QualityEstimate | undefined,
  input: { modelId: string; category: TaskCategory; stats: RoutingStatsSnapshot; minSamples: number; enabled: boolean },
): QualityEstimate | undefined {
  if (!estimate || !input.enabled) return estimate;
  const picked = pickRate(input);
  if (!picked) return estimate;
  const rate = unusableRate(picked.stats);
  return {
    ...estimate,
    score: round3(estimate.score * (1 - rate)),
    truncation: { rawScore: estimate.score, rate: round3(rate), sampleCount: picked.stats.sampleCount, scope: picked.scope },
  };
}

function pickRate(input: {
  modelId: string;
  category: TaskCategory;
  stats: RoutingStatsSnapshot;
  minSamples: number;
}): { stats: TruncationStats; scope: "category" | "model" } | undefined {
  const byCategory = input.stats.truncationByCategory.get(outputKey(input.modelId, input.category));
  if (byCategory && byCategory.sampleCount >= input.minSamples) return { stats: byCategory, scope: "category" };
  const overall = input.stats.models.get(input.modelId)?.truncation;
  if (overall && overall.sampleCount >= input.minSamples) return { stats: overall, scope: "model" };
  return undefined;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
