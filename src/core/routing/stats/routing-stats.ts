import type { TaskCategory } from "../routing.types.js";

/**
 * Precomputed historical aggregates used by routing. Routing only ever reads a
 * snapshot; refreshing happens off the request path. No value here is invented:
 * a field is undefined when there are no observations for it.
 */
export interface ModelStats {
  modelId: string;
  /** Requests in the window (success + provider failures; client errors excluded). */
  sampleCount: number;
  successRate?: number;
  latencyAvgMs?: number;
  latencyP50Ms?: number;
  latencyP95Ms?: number;
  ttftP50Ms?: number;
  /** Median decode throughput: output tokens / (latency - TTFT), streamed successful calls with usage. */
  outputTokensPerSec?: number;
}

export interface OutputTokenStats {
  sampleCount: number;
  p10: number;
  p50: number;
  p90: number;
}

export interface RoutingStatsSnapshot {
  generatedAt: Date;
  source: "postgres" | "memory" | "none";
  windowHours: number;
  models: ReadonlyMap<string, ModelStats>;
  /** Keyed by `${modelId}|${category}`. */
  outputTokens: ReadonlyMap<string, OutputTokenStats>;
}

export interface StatsObservation {
  modelId: string;
  category?: TaskCategory;
  success: boolean;
  /** The failure was the provider's fault (counts against success rate). */
  providerFailure: boolean;
  latencyMs: number;
  ttftMs: number | null;
  generationMs: number | null;
  outputTokens: number | null;
  timestamp: number;
}

export interface RoutingStatsSource {
  readonly name: string;
  snapshot(): RoutingStatsSnapshot;
  /** Feed one finished request (in-memory sources); persistent sources may ignore it. */
  observe(o: StatsObservation): void;
  start(): void;
  stop(): Promise<void>;
}

export const outputKey = (modelId: string, category: string) => `${modelId}|${category}`;

/** Provider-attributable error codes (client errors and cancellations are excluded). */
export const PROVIDER_FAILURE_CODES: ReadonlySet<string> = new Set([
  "provider_timeout",
  "provider_unavailable",
  "provider_bad_response",
  "provider_network_error",
  "provider_rate_limited",
  "provider_authentication_failed",
  "provider_model_not_found",
]);

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

export const EMPTY_STATS: RoutingStatsSnapshot = {
  generatedAt: new Date(0),
  source: "none",
  windowHours: 0,
  models: new Map(),
  outputTokens: new Map(),
};

/**
 * Rolling-window statistics kept in process memory. Used when there is no
 * database, and in tests. Bounded: at most `windowSize` observations per key.
 */
export class InMemoryRoutingStats implements RoutingStatsSource {
  readonly name = "memory";
  private readonly byModel = new Map<string, StatsObservation[]>();
  private readonly byModelCategory = new Map<string, number[]>();
  private cached: RoutingStatsSnapshot | null = null;

  constructor(
    private readonly windowSize = 500,
    private readonly windowHours = 24 * 7,
  ) {}

  observe(o: StatsObservation): void {
    if (!o.success && !o.providerFailure) return; // client errors say nothing about the model
    push(this.byModel, o.modelId, o, this.windowSize);
    if (o.success && o.category && o.outputTokens !== null) {
      push(this.byModelCategory, outputKey(o.modelId, o.category), o.outputTokens, this.windowSize);
    }
    this.cached = null;
  }

  snapshot(): RoutingStatsSnapshot {
    if (this.cached) return this.cached;
    const cutoff = Date.now() - this.windowHours * 3_600_000;
    const models = new Map<string, ModelStats>();
    for (const [modelId, all] of this.byModel) {
      const obs = all.filter((o) => o.timestamp >= cutoff);
      if (obs.length === 0) continue;
      const ok = obs.filter((o) => o.success);
      const lat = ok.map((o) => o.latencyMs).sort((a, b) => a - b);
      const ttft = ok.flatMap((o) => (o.ttftMs !== null ? [o.ttftMs] : [])).sort((a, b) => a - b);
      const tps = ok
        .flatMap((o) =>
          o.outputTokens && o.ttftMs !== null && o.latencyMs > o.ttftMs ? [(o.outputTokens * 1000) / (o.latencyMs - o.ttftMs)] : [],
        )
        .sort((a, b) => a - b);
      models.set(modelId, {
        modelId,
        sampleCount: obs.length,
        successRate: ok.length / obs.length,
        ...(lat.length ? { latencyAvgMs: lat.reduce((s, v) => s + v, 0) / lat.length, latencyP50Ms: percentile(lat, 0.5), latencyP95Ms: percentile(lat, 0.95) } : {}),
        ...(ttft.length ? { ttftP50Ms: percentile(ttft, 0.5) } : {}),
        ...(tps.length ? { outputTokensPerSec: percentile(tps, 0.5) } : {}),
      });
    }
    const outputTokens = new Map<string, OutputTokenStats>();
    for (const [key, values] of this.byModelCategory) {
      const s = [...values].sort((a, b) => a - b);
      outputTokens.set(key, { sampleCount: s.length, p10: percentile(s, 0.1), p50: percentile(s, 0.5), p90: percentile(s, 0.9) });
    }
    this.cached = { generatedAt: new Date(), source: "memory", windowHours: this.windowHours, models, outputTokens };
    return this.cached;
  }

  start(): void {}
  async stop(): Promise<void> {}
}

function push<T>(map: Map<string, T[]>, key: string, value: T, max: number) {
  let arr = map.get(key);
  if (!arr) map.set(key, (arr = []));
  arr.push(value);
  if (arr.length > max) arr.splice(0, arr.length - max);
}
