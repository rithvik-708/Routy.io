import type { RoutingConfig } from "../routing.config.js";
import type { LatencyEstimate } from "../routing.types.js";
import type { RoutingStatsSnapshot } from "../stats/routing-stats.js";

export type HealthLevel = "healthy" | "degraded" | "down";

/**
 * Approximate end-to-end latency for a candidate.
 *   historical:     median TTFT + expected output tokens / median tokens-per-second
 *   historical_p50: median latency (when throughput data is missing)
 *   config_fallback: configured per-model or default value (insufficient history)
 * A degraded or down model/provider gets a configured penalty factor.
 */
export function estimateLatency(opts: {
  modelId: string;
  expectedOutputTokens: number;
  stats: RoutingStatsSnapshot;
  minSamples: number;
  health: HealthLevel;
  cfg: RoutingConfig;
}): LatencyEstimate {
  const s = opts.stats.models.get(opts.modelId);
  const factor =
    opts.health === "down" ? opts.cfg.health.downLatencyFactor : opts.health === "degraded" ? opts.cfg.health.degradedLatencyFactor : 1;
  const done = (ms: number, source: LatencyEstimate["source"], sampleCount: number): LatencyEstimate => ({
    expectedMs: Math.round(ms * factor),
    source,
    sampleCount,
    healthPenaltyFactor: factor,
  });
  if (s && s.sampleCount >= opts.minSamples) {
    if (s.ttftP50Ms !== undefined && s.outputTokensPerSec !== undefined && s.outputTokensPerSec > 0) {
      return done(s.ttftP50Ms + (opts.expectedOutputTokens / s.outputTokensPerSec) * 1000, "historical", s.sampleCount);
    }
    if (s.latencyP50Ms !== undefined) return done(s.latencyP50Ms, "historical_p50", s.sampleCount);
  }
  const fallback = opts.cfg.models[opts.modelId]?.fallbackLatencyMs ?? opts.cfg.defaultFallbackLatencyMs;
  return done(fallback, "config_fallback", s?.sampleCount ?? 0);
}
