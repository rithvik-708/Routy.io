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
 *   config_fallback: configured per-model or default value (insufficient history), plus a
 *                   prompt-size term: fallbackPerInputTokenMs x input tokens (R-39).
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
  /**
   * config_fallback: per-input-token time when the model configures none (the generator
   * passes the median measured slope, else the configured default). Default: the config's
   * defaultFallbackPerInputTokenMs.
   */
  fallbackPerInputTokenMs?: number;
  stats: RoutingStatsSnapshot;
  minSamples: number;
  health: HealthLevel;
  cfg: RoutingConfig;
}): LatencyEstimate {
  const s = opts.stats.models.get(opts.modelId);
  const factor =
    opts.health === "down" ? opts.cfg.health.downLatencyFactor : opts.health === "degraded" ? opts.cfg.health.degradedLatencyFactor : 1;
  const typical = s && s.sampleCount >= opts.minSamples && s.latencyP50Ms !== undefined ? Math.round(s.latencyP50Ms) : undefined;
  const done = (ms: number, source: LatencyEstimate["source"], sampleCount: number, inputTermMs?: number, decode?: { msPerToken: number; ttftMs: number }): LatencyEstimate => ({
    expectedMs: Math.round(ms * factor),
    source,
    sampleCount,
    healthPenaltyFactor: factor,
    // Reported after the health penalty, like expectedMs, so the parts add up.
    ...(inputTermMs !== undefined ? { inputTermMs: Math.round(inputTermMs * factor) } : {}),
    ...(typical !== undefined ? { typicalTurnMs: typical } : {}),
    ...(decode ? { decodeMsPerToken: Math.round(decode.msPerToken * 1000) / 1000, ttftMs: Math.round(decode.ttftMs) } : {}),
  });
  if (s && s.sampleCount >= opts.minSamples) {
    if (s.ttftP50Ms !== undefined && s.outputTokensPerSec !== undefined && s.outputTokensPerSec > 0) {
      const msPerToken = 1000 / s.outputTokensPerSec;
      const decodeMs = opts.expectedOutputTokens * msPerToken;
      const fit = s.ttftByInput;
      if (fit && opts.useInputFit !== false && opts.inputTokens !== undefined && fit.sampleCount >= opts.minSamples) {
        const x = Math.min(fit.maxInputTokens, Math.max(fit.minInputTokens, opts.inputTokens));
        const inputTermMs = fit.perInputTokenMs * x;
        return done(fit.interceptMs + inputTermMs + decodeMs, "historical", s.sampleCount, inputTermMs, { msPerToken, ttftMs: fit.interceptMs + inputTermMs });
      }
      return done(s.ttftP50Ms + decodeMs, "historical", s.sampleCount, undefined, { msPerToken, ttftMs: s.ttftP50Ms });
    }
    if (s.latencyP50Ms !== undefined) return done(s.latencyP50Ms, "historical_p50", s.sampleCount);
  }
  const modelCfg = opts.cfg.models[opts.modelId];
  const fallback = modelCfg?.fallbackLatencyMs ?? opts.cfg.defaultFallbackLatencyMs;
  const perToken = modelCfg?.fallbackPerInputTokenMs ?? opts.fallbackPerInputTokenMs ?? opts.cfg.defaultFallbackPerInputTokenMs;
  if (opts.inputTokens !== undefined && perToken > 0) {
    const inputTermMs = perToken * Math.max(0, opts.inputTokens);
    return done(fallback + inputTermMs, "config_fallback", s?.sampleCount ?? 0, inputTermMs);
  }
  return done(fallback, "config_fallback", s?.sampleCount ?? 0);
}

/**
 * The fallback prior's per-input-token time from measured models: the median slope of the
 * prompt-size TTFT fits that have enough samples. Undefined when no model has one.
 */
export function pooledPerInputTokenMs(stats: RoutingStatsSnapshot, minSamples: number): number | undefined {
  const slopes: number[] = [];
  for (const s of stats.models.values()) {
    const fit = s.ttftByInput;
    if (fit && fit.sampleCount >= minSamples && fit.perInputTokenMs > 0) slopes.push(fit.perInputTokenMs);
  }
  if (slopes.length === 0) return undefined;
  slopes.sort((a, b) => a - b);
  const m = Math.floor(slopes.length / 2);
  return slopes.length % 2 ? slopes[m]! : (slopes[m - 1]! + slopes[m]!) / 2;
}
