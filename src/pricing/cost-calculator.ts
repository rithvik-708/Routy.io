import type { TokenUsage } from "../core/inference/inference.types.js";
import type { ModelPricing } from "../core/models/model.types.js";

export type CostStatus =
  | "estimated"
  /** No pricing metadata is configured for the model. */
  | "pricing_unknown"
  /** The provider did not report the token counts the estimate needs. */
  | "usage_unavailable";

export interface CostEstimate {
  /** Estimated cost in USD based on configured list prices; NOT the provider's billed amount. */
  estimatedCostUsd: number | null;
  status: CostStatus;
  /** The exact pricing used, persisted alongside the estimate for auditability. */
  pricingSnapshot: ModelPricing | null;
}

/**
 * estimatedCostUsd = (inputTokens / 1e6) * inputPrice + (outputTokens / 1e6) * outputPrice
 *
 * Only provider-reported token counts are used. Missing pricing or usage yields a
 * null estimate rather than a guess.
 */
export function estimateCost(usage: TokenUsage, pricing: ModelPricing | null): CostEstimate {
  if (!pricing) return { estimatedCostUsd: null, status: "pricing_unknown", pricingSnapshot: null };
  if (usage.source !== "provider" || usage.inputTokens === null || usage.outputTokens === null) {
    return { estimatedCostUsd: null, status: "usage_unavailable", pricingSnapshot: pricing };
  }
  const cost =
    (usage.inputTokens / 1_000_000) * pricing.inputPerMillionTokens +
    (usage.outputTokens / 1_000_000) * pricing.outputPerMillionTokens;
  // Round to 10 decimal places (sub-micro-dollar) to avoid float noise in storage.
  return { estimatedCostUsd: Math.round(cost * 1e10) / 1e10, status: "estimated", pricingSnapshot: pricing };
}
