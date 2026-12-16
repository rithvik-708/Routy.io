import type { ModelPricing } from "../../models/model.types.js";
import { priceTokens } from "../../../pricing/cost-calculator.js";
import { DEFAULT_OUTPUT_TOKENS, type RoutingConfig } from "../routing.config.js";
import type { ComplexityLevel, CostEstimate, OutputLengthEstimate, TaskCategory } from "../routing.types.js";
import { outputKey, type RoutingStatsSnapshot } from "../stats/routing-stats.js";

/**
 * Expected output length. Order of preference:
 *   session    (the session's current model only, from its own recent agent turns in
 *               this session, when there are enough: the closest evidence of what this
 *               agent's turns produce on it; other candidates use their own history)
 *   historical (this model + category, >= minSamples successful calls)
 *   heuristic  (category base x complexity multiplier from config)
 * Always capped by the request's max_tokens. Bounds express the uncertainty.
 */
export function estimateOutputLength(opts: {
  modelId: string;
  category: TaskCategory;
  complexity: ComplexityLevel;
  maxTokens?: number | undefined;
  stats: RoutingStatsSnapshot;
  minSamples: number;
  cfg: RoutingConfig["outputLength"];
  /** The session's average output tokens over its recent turns, and how many turns that is. */
  session?: { avgOutputTokens: number | null; samples: number; minTurns: number } | undefined;
}): OutputLengthEstimate {
  const cap = (n: number) => Math.max(1, Math.round(opts.maxTokens !== undefined ? Math.min(n, opts.maxTokens) : n));
  const sess = opts.session;
  if (sess && sess.minTurns > 0 && sess.avgOutputTokens !== null && sess.samples >= sess.minTurns) {
    const avg = sess.avgOutputTokens;
    return {
      expectedTokens: cap(avg),
      lowerBound: cap(avg * opts.cfg.lowerBoundFactor),
      upperBound: cap(avg * opts.cfg.upperBoundFactor),
      confidence: Math.min(0.7, 0.4 + sess.samples / 20),
      source: "session",
    };
  }
  const hist = opts.stats.outputTokens.get(outputKey(opts.modelId, opts.category));
  if (hist && hist.sampleCount >= opts.minSamples) {
    return {
      expectedTokens: cap(hist.p50),
      lowerBound: cap(hist.p10),
      upperBound: cap(hist.p90),
      confidence: Math.min(0.8, 0.4 + hist.sampleCount / 100),
      source: "historical",
    };
  }
  const base = opts.cfg.baseTokensByCategory[opts.category] ?? DEFAULT_OUTPUT_TOKENS[opts.category];
  const expected = base * opts.cfg.complexityMultiplier[opts.complexity];
  return {
    expectedTokens: cap(expected),
    lowerBound: cap(expected * opts.cfg.lowerBoundFactor),
    upperBound: cap(expected * opts.cfg.upperBoundFactor),
    confidence: 0.3,
    source: "heuristic",
  };
}

const usd = (inTok: number, outTok: number, p: ModelPricing, cachedInputTokens: number) =>
  priceTokens({ inputTokens: inTok, outputTokens: outTok, cachedInputTokens }, p).usd;

/**
 * Pre-inference cost estimate (spec formula). Unknown pricing yields
 * `known: false` and no numbers: unknown is never treated as free.
 */
export function estimateCandidateCost(
  inputTokens: number,
  output: OutputLengthEstimate,
  pricing: ModelPricing | null,
  /** Of inputTokens, how many are expected to be read from this model's prompt cache. */
  cachedInputTokens = 0,
): CostEstimate {
  if (!pricing) return { known: false };
  const round = (n: number) => Math.round(n * 1e10) / 1e10;
  return {
    known: true,
    expectedUsd: round(usd(inputTokens, output.expectedTokens, pricing, cachedInputTokens)),
    lowerUsd: round(usd(inputTokens, output.lowerBound, pricing, cachedInputTokens)),
    upperUsd: round(usd(inputTokens, output.upperBound, pricing, cachedInputTokens)),
    pricingVersion: pricing.version,
  };
}
