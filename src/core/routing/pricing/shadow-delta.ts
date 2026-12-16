import type { TokenUsage } from "../../inference/inference.types.js";
import type { ModelPricing } from "../../models/model.types.js";
import { priceTokens } from "../../../pricing/cost-calculator.js";

/**
 * Shadow cost delta from what actually happened: the executed call's provider-reported usage
 * (cache reads and writes included), priced at the shadow choice's prices minus the same usage at
 * the executed model's prices. Null when usage was not reported or either model has no price.
 * Positive = the shadow choice would have cost more.
 */
export function measuredShadowDelta(usage: TokenUsage | null | undefined, shadowPricing: ModelPricing | null | undefined, executedPricing: ModelPricing | null | undefined): number | null {
  if (!usage || usage.source !== "provider" || usage.inputTokens === null || usage.outputTokens === null) return null;
  if (!shadowPricing || !executedPricing) return null;
  const counts = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    cacheWriteInputTokens: usage.cacheWriteInputTokens,
  };
  const delta = priceTokens(counts, shadowPricing).usd - priceTokens(counts, executedPricing).usd;
  return Math.round(delta * 1e10) / 1e10;
}
