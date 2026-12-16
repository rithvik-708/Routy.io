import type { TokenUsage } from "../core/inference/inference.types.js";
import type { ModelPricing } from "../core/models/model.types.js";

export type CostStatus =
  | "estimated"
  /**
   * Estimated, but the usage had cache reads or writes and the price has no cache price for
   * them, so those tokens were priced at the full input price (an overestimate).
   */
  | "estimated_without_cache_prices"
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

export interface TokenCounts {
  /** All prompt tokens, cache reads and writes included (TokenUsage semantics). */
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number | null | undefined;
  cacheWriteInputTokens?: number | null | undefined;
}

export interface TokenCost {
  usd: number;
  /** False when cache tokens were present but priced at the full input price. */
  cachePriced: boolean;
}

const round10 = (n: number) => Math.round(n * 1e10) / 1e10;

/**
 * cost = (input − cached − writes)·in + cached·cacheRead + writes·cacheWrite + output·out,
 * per million tokens. A missing cache price falls back to the input price (cachePriced false).
 * Cached and written counts are clamped so they never exceed the input they are part of.
 */
export function priceTokens(t: TokenCounts, p: ModelPricing): TokenCost {
  const input = Math.max(0, t.inputTokens);
  const cached = Math.min(Math.max(0, t.cachedInputTokens ?? 0), input);
  const writes = Math.min(Math.max(0, t.cacheWriteInputTokens ?? 0), input - cached);
  const uncached = input - cached - writes;
  const readPrice = p.cacheReadPerMillionTokens ?? p.inputPerMillionTokens;
  const writePrice = p.cacheWritePerMillionTokens ?? p.inputPerMillionTokens;
  const cachePriced =
    (cached === 0 || p.cacheReadPerMillionTokens !== undefined) && (writes === 0 || p.cacheWritePerMillionTokens !== undefined);
  const usd =
    (uncached * p.inputPerMillionTokens + cached * readPrice + writes * writePrice + Math.max(0, t.outputTokens) * p.outputPerMillionTokens) /
    1_000_000;
  return { usd, cachePriced };
}

/**
 * Cost from provider-reported usage at configured list prices. Missing pricing or usage
 * yields a null estimate rather than a guess.
 */
export function estimateCost(usage: TokenUsage, pricing: ModelPricing | null): CostEstimate {
  if (!pricing) return { estimatedCostUsd: null, status: "pricing_unknown", pricingSnapshot: null };
  if (usage.source !== "provider" || usage.inputTokens === null || usage.outputTokens === null) {
    return { estimatedCostUsd: null, status: "usage_unavailable", pricingSnapshot: pricing };
  }
  const { usd, cachePriced } = priceTokens(
    {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      cacheWriteInputTokens: usage.cacheWriteInputTokens,
    },
    pricing,
  );
  // Round to 10 decimal places (sub-micro-dollar) to avoid float noise in storage.
  return {
    estimatedCostUsd: round10(usd),
    status: cachePriced ? "estimated" : "estimated_without_cache_prices",
    pricingSnapshot: pricing,
  };
}
