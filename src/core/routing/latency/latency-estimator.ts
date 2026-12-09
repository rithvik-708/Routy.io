import type { RoutingConfig } from "../routing.config.js";
import type { LatencyEstimate } from "../routing.types.js";
import type { ModelStats, RoutingStatsSnapshot } from "../stats/routing-stats.js";

export type HealthLevel = "healthy" | "degraded" | "down";

/**
 * Approximate end-to-end latency for a candidate.
 *   historical:     TTFT + expected output tokens / median tokens-per-second, where TTFT is
 *                   the model's fitted interceptMs + perInputTokenMs x input tokens when it
 *                   has a regression (prompt size drives prefill) and `useInputFit` allows
 *                   it, else its median TTFT. The prompt size is clamped to the range the
 *                   fit was made on: no extrapolation to prompts far larger than observed.
 *   historical_p50: median latency (when throughput data is missing)
 *   config_fallback: configured per-model or default value (insufficient history)
 * A degraded or down model/provider gets a configured penalty factor.
 */
/** Whether a model's stats would give a historical estimate, and with it a prompt-size fit. */
export function hasUsableInputFit(s: ModelStats | undefined, minSamples: number): { historical: boolean; fit: boolean } {
  const historical = !!s && s.sampleCount >= minSamples && s.ttftP50Ms !== undefined && s.outputTokensPerSec !== undefined && s.outputTokensPerSec > 0;
  return { historical, fit: historical && !!s!.ttftByInput && s!.ttftByInput.sampleCount >= minSamples };
}

export function estimateLatency(opts: {
  modelId: string;
  expectedOutputTokens: number;
  /** Estimated prompt tokens of this request (enables the prompt-size TTFT term). */
  inputTokens?: number;
  /**
   * Whether the prompt-size fit may be used. The candidate generator turns it off unless
   * every candidate with history has a fit, so candidates are compared on one formula.
   * Default true.
   */
  useInputFit?: boolean;
  stats: RoutingStatsSnapshot;
  minSamples: number;
  health: HealthLevel;
  cfg: RoutingConfig;
}): LatencyEstimate {
  const s = opts.stats.models.get(opts.modelId);
  const factor =
    opts.health === "down" ? opts.cfg.health.downLatencyFactor : opts.health === "degraded" ? opts.cfg.health.degradedLatencyFactor : 1;
  const typical = s && s.sampleCount >= opts.minSamples && s.latencyP50Ms !== undefined ? Math.round(s.latencyP50Ms) : undefined;
  const done = (ms: number, source: LatencyEstimate["source"], sampleCount: number, inputTermMs?: number): LatencyEstimate => ({
    expectedMs: Math.round(ms * factor),
    source,
    sampleCount,
    healthPenaltyFactor: factor,
    // Reported after the health penalty, like expectedMs, so the parts add up.
    ...(inputTermMs !== undefined ? { inputTermMs: Math.round(inputTermMs * factor) } : {}),
    ...(typical !== undefined ? { typicalTurnMs: typical } : {}),
  });
  if (s && s.sampleCount >= opts.minSamples) {
    if (s.ttftP50Ms !== undefined && s.outputTokensPerSec !== undefined && s.outputTokensPerSec > 0) {
      const decodeMs = (opts.expectedOutputTokens / s.outputTokensPerSec) * 1000;
      const fit = s.ttftByInput;
      if (fit && opts.useInputFit !== false && opts.inputTokens !== undefined && fit.sampleCount >= opts.minSamples) {
        const x = Math.min(fit.maxInputTokens, Math.max(fit.minInputTokens, opts.inputTokens));
        const inputTermMs = fit.perInputTokenMs * x;
        return done(fit.interceptMs + inputTermMs + decodeMs, "historical", s.sampleCount, inputTermMs);
      }
      return done(s.ttftP50Ms + decodeMs, "historical", s.sampleCount);
    }
    if (s.latencyP50Ms !== undefined) return done(s.latencyP50Ms, "historical_p50", s.sampleCount);
  }
  const fallback = opts.cfg.models[opts.modelId]?.fallbackLatencyMs ?? opts.cfg.defaultFallbackLatencyMs;
  return done(fallback, "config_fallback", s?.sampleCount ?? 0);
}
