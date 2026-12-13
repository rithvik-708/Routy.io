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
  /**
   * TTFT as a function of prompt size, fitted over successful streamed calls with
   * provider-reported input tokens: ttft ~ interceptMs + perInputTokenMs x inputTokens.
   * Prefill dominates TTFT for large agent prompts, so one median for a 200-token title
   * request and a 100k-token agent turn misestimates both. Absent without enough data, when
   * the observed prompt sizes are too close together (see regressionOrNull), or when the
   * fitted slope is not positive. min/maxInputTokens bound the prompt sizes it was fitted
   * on: estimates clamp to that range instead of extrapolating.
   */
  ttftByInput?: TtftFit;
  /** Median decode throughput: output tokens / (latency - TTFT), streamed successful calls with usage. */
  outputTokensPerSec?: number;
  /** Cut-off rate over all of this model's agent turns in the window; see TruncationStats. */
  truncation?: TruncationStats;
}

/**
 * How often a model's agent turns were cut off at the token limit (isCutOffReply).
 * The denominator is agent turns the model answered successfully, including replies
 * that were cut off and then discarded by the pre-response truncation fallback.
 */
export interface TruncationStats {
  sampleCount: number;
  truncatedCount: number;
  /** Cut-off rate: truncatedCount / sampleCount. */
  rate: number;
  /**
   * Agent turns whose tool call came back as text (R-54), served or discarded by the fallback.
   * Like a cut-off, not a usable answer. Absent when there were none.
   */
  textToolCallCount?: number;
}

/** Share of agent turns that were not a usable answer: cut off, or a tool call written as text (R-54). */
export const unusableRate = (t: TruncationStats): number => (t.sampleCount > 0 ? (t.truncatedCount + (t.textToolCallCount ?? 0)) / t.sampleCount : 0);

export interface OutputTokenStats {
  sampleCount: number;
  p10: number;
  p50: number;
  p90: number;
}

export interface RoutingStatsSnapshot {
  generatedAt: Date;
  source: "postgres" | "memory" | "none";
  /** Long window: output-token priors and cut-off rates. */
  windowHours: number;
  /** Recent window: success rate and latency (absent: the same as windowHours). */
  recentWindowHours?: number;
  models: ReadonlyMap<string, ModelStats>;
  /** Keyed by `${modelId}|${category}`. */
  outputTokens: ReadonlyMap<string, OutputTokenStats>;
  /** Cut-off rate per model and task category, keyed by `${modelId}|${category}`. */
  truncationByCategory: ReadonlyMap<string, TruncationStats>;
}

export interface StatsObservation {
  modelId: string;
  category?: TaskCategory;
  success: boolean;
  /** The failure was the provider's fault (counts against success rate). */
  providerFailure: boolean;
  /**
   * The call failed on a provider timeout. Its elapsed time is a latency sample (a model
   * that times out is slow, not just unreliable); other failures' times are not.
   */
  timedOut?: boolean;
  latencyMs: number;
  ttftMs: number | null;
  generationMs: number | null;
  /** Provider-reported prompt tokens, when known (TTFT regression). */
  inputTokens?: number | null;
  outputTokens: number | null;
  timestamp: number;
  /** The request carried tool definitions (an agent turn). */
  agentTurn?: boolean;
  /** The reply was cut off at the token limit (isCutOffReply). */
  truncated?: boolean;
  /** The agent turn's tool call came back as text (R-54): counted like a cut-off. */
  toolCallAsText?: boolean;
  /**
   * A cut-off reply that the pre-response truncation fallback discarded. It counts
   * towards the cut-off rate only: it has no telemetry row of its own, and it is
   * neither a provider failure nor a latency sample.
   */
  truncationOnly?: boolean;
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

export interface TtftFit {
  interceptMs: number;
  perInputTokenMs: number;
  sampleCount: number;
  minInputTokens: number;
  maxInputTokens: number;
}

/** A fit needs prompt sizes spread over at least this many tokens, and the largest at least twice the smallest. */
export const TTFT_FIT_MIN_SPREAD_TOKENS = 1_000;

/**
 * Provider-attributable error codes (client errors and cancellations are excluded).
 * provider_rate_limited is not one: a 429 (of either rateLimitScope) says the call was not
 * admitted, not that the model's replies fail, and must not lower its success rate. A
 * per-model 429 is acted on where it can help: same-provider fallback within the request,
 * and the session's consecutive-failure count (R-43).
 */
export const PROVIDER_FAILURE_CODES: ReadonlySet<string> = new Set([
  "provider_timeout",
  "provider_unavailable",
  "provider_bad_response",
  "provider_network_error",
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

/**
 * Least-squares fit of TTFT on input tokens; null without at least 3 points, enough spread
 * of prompt sizes, or a positive slope. Computed on centred values: the one-pass formula
 * (n·Σx² − (Σx)²) loses all precision for large, close token counts.
 */
export function ttftRegression(points: ReadonlyArray<readonly [number, number]>): TtftFit | null {
  const n = points.length;
  if (n < 3) return null;
  let mx = 0, my = 0, min = Infinity, max = -Infinity;
  for (const [x, y] of points) {
    mx += x;
    my += y;
    if (x < min) min = x;
    if (x > max) max = x;
  }
  mx /= n;
  my /= n;
  let sxx = 0, sxy = 0, ox = 0, oy = 0;
  for (const [x, y] of points) {
    sxx += (x - mx) * (x - mx);
    sxy += (x - mx) * (y - my);
    ox += x * x;
    oy += x * y;
  }
  if (sxx <= 0) return null;
  const slope = sxy / sxx;
  return regressionOrNull(my - slope * mx, slope, n, { min, max, originSlope: ox > 0 ? oy / ox : null });
}

/**
 * A fit usable for estimates: finite, with a positive slope, over prompt sizes spread
 * enough to say something about size (TTFT_FIT_MIN_SPREAD_TOKENS, and max >= 2 x min).
 * A negative intercept is not clamped to 0 with the same slope (that shifts every estimate
 * up by |intercept|): the line is refitted through the origin (originSlope = Σxy / Σx²).
 */
export function regressionOrNull(
  intercept: number | null,
  slope: number | null,
  n: number,
  range: { min: number | null; max: number | null; originSlope: number | null },
): TtftFit | null {
  const { min, max } = range;
  if (min === null || max === null || !Number.isFinite(min) || !Number.isFinite(max)) return null;
  if (max - min < TTFT_FIT_MIN_SPREAD_TOKENS || max < 2 * Math.max(min, 1)) return null;
  if (intercept === null || slope === null || !Number.isFinite(intercept) || !Number.isFinite(slope)) return null;
  let a = intercept;
  let b = slope;
  if (a < 0) {
    if (range.originSlope === null || !Number.isFinite(range.originSlope)) return null;
    a = 0;
    b = range.originSlope;
  }
  if (b <= 0) return null;
  return { interceptMs: a, perInputTokenMs: b, sampleCount: n, minInputTokens: min, maxInputTokens: max };
}

export const EMPTY_STATS: RoutingStatsSnapshot = {
  generatedAt: new Date(0),
  source: "none",
  windowHours: 0,
  models: new Map(),
  outputTokens: new Map(),
  truncationByCategory: new Map(),
};

export function truncationStats(sampleCount: number, truncatedCount: number, textToolCallCount = 0): TruncationStats | undefined {
  return sampleCount > 0
    ? { sampleCount, truncatedCount, rate: truncatedCount / sampleCount, ...(textToolCallCount > 0 ? { textToolCallCount } : {}) }
    : undefined;
}

/** An unchanged in-memory snapshot is rebuilt after this long, so old observations leave the window. */
const MAX_SNAPSHOT_AGE_MS = 60_000;

/**
 * Rolling-window statistics kept in process memory. Used when there is no
 * database, and in tests. Bounded: at most `windowSize` observations per key.
 *
 * Rebuilding the snapshot sorts the whole window, which costs more than a routing
 * decision itself. It is rebuilt at most once per `minRebuildMs` (when observations
 * arrived since); in between, routing reads the previous snapshot. 0 = rebuild on
 * every read after a change. Without new observations the snapshot is still rebuilt once
 * it is MAX_SNAPSHOT_AGE_MS old, so observations age out of the window when traffic stops.
 * A clock that went backwards (an NTP step) forces a rebuild instead of freezing the cache.
 */
export class InMemoryRoutingStats implements RoutingStatsSource {
  readonly name = "memory";
  private readonly byModel = new Map<string, StatsObservation[]>();
  private readonly byModelCategory = new Map<string, number[]>();
  /** Agent-turn outcomes, per model and per model|category. */
  private readonly cutOffsByModel = new Map<string, CutOffSample[]>();
  private readonly cutOffsByCategory = new Map<string, CutOffSample[]>();
  private cached: RoutingStatsSnapshot | null = null;
  private dirty = false;
  private builtAt = 0;

  constructor(
    private readonly windowSize = 500,
    private readonly windowHours = 24 * 7,
    opts: {
      /** Success rate and latency use only this recent part of the window (default: all of it). */
      recentWindowHours?: number;
      /** Rebuild the snapshot at most this often after new observations (0 = on every read after a change). */
      minRebuildMs?: number;
      /** A model with fewer recent observations than this uses its whole window for success rate and latency (default 5). */
      minSamples?: number;
      now?: () => number;
    } = {},
  ) {
    this.recentWindowHours = opts.recentWindowHours ?? windowHours;
    this.minRebuildMs = opts.minRebuildMs ?? 0;
    this.minSamples = opts.minSamples ?? 5;
    this.now = opts.now ?? Date.now;
  }

  private readonly recentWindowHours: number;
  private readonly minRebuildMs: number;
  private readonly minSamples: number;
  private readonly now: () => number;

  observe(o: StatsObservation): void {
    if (!o.success && !o.providerFailure) return; // client errors say nothing about the model
    if (o.success && o.agentTurn) {
      const sample = { truncated: o.truncated === true, textToolCall: o.toolCallAsText === true, timestamp: o.timestamp };
      push(this.cutOffsByModel, o.modelId, sample, this.windowSize);
      if (o.category) push(this.cutOffsByCategory, outputKey(o.modelId, o.category), sample, this.windowSize);
    }
    this.dirty = true;
    if (o.truncationOnly) return;
    push(this.byModel, o.modelId, o, this.windowSize);
    if (o.success && o.category && o.outputTokens !== null) {
      push(this.byModelCategory, outputKey(o.modelId, o.category), o.outputTokens, this.windowSize);
    }
  }

  snapshot(): RoutingStatsSnapshot {
    const now = this.now();
    const age = now - this.builtAt;
    const fresh = age >= 0 && (this.dirty ? age < this.minRebuildMs : age < Math.max(this.minRebuildMs, MAX_SNAPSHOT_AGE_MS));
    if (this.cached && fresh) return this.cached;
    this.dirty = false;
    this.builtAt = now;
    const cutoff = now - this.windowHours * 3_600_000;
    const recentCutoff = now - Math.min(this.recentWindowHours, this.windowHours) * 3_600_000;
    const models = new Map<string, ModelStats>();
    for (const [modelId, all] of this.byModel) {
      const recent = all.filter((o) => o.timestamp >= recentCutoff);
      // Too few recent calls: the whole window, so a low-traffic model keeps its history.
      const obs = recent.length >= this.minSamples ? recent : all.filter((o) => o.timestamp >= cutoff);
      if (obs.length === 0) continue;
      const ok = obs.filter((o) => o.success);
      const lat = obs.filter((o) => o.success || o.timedOut).map((o) => o.latencyMs).sort((a, b) => a - b);
      const ttft = ok.flatMap((o) => (o.ttftMs !== null ? [o.ttftMs] : [])).sort((a, b) => a - b);
      const tps = ok
        .flatMap((o) =>
          o.outputTokens && o.ttftMs !== null && o.latencyMs > o.ttftMs ? [(o.outputTokens * 1000) / (o.latencyMs - o.ttftMs)] : [],
        )
        .sort((a, b) => a - b);
      const fit = ttftRegression(ok.flatMap((o) => (o.ttftMs !== null && o.inputTokens != null ? [[o.inputTokens, o.ttftMs] as const] : [])));
      models.set(modelId, {
        modelId,
        sampleCount: obs.length,
        ...(fit ? { ttftByInput: fit } : {}),
        successRate: ok.length / obs.length,
        ...(lat.length ? { latencyAvgMs: lat.reduce((s, v) => s + v, 0) / lat.length, latencyP50Ms: percentile(lat, 0.5), latencyP95Ms: percentile(lat, 0.95) } : {}),
        ...(ttft.length ? { ttftP50Ms: percentile(ttft, 0.5) } : {}),
        ...(tps.length ? { outputTokensPerSec: percentile(tps, 0.5) } : {}),
      });
    }
    const rate = (samples: CutOffSample[]) => {
      const s = samples.filter((x) => x.timestamp >= cutoff);
      return truncationStats(s.length, s.filter((x) => x.truncated).length, s.filter((x) => x.textToolCall).length);
    };
    for (const [modelId, samples] of this.cutOffsByModel) {
      const t = rate(samples);
      if (t) models.set(modelId, { ...(models.get(modelId) ?? { modelId, sampleCount: 0 }), truncation: t });
    }
    const truncationByCategory = new Map<string, TruncationStats>();
    for (const [key, samples] of this.cutOffsByCategory) {
      const t = rate(samples);
      if (t) truncationByCategory.set(key, t);
    }
    const outputTokens = new Map<string, OutputTokenStats>();
    for (const [key, values] of this.byModelCategory) {
      const s = [...values].sort((a, b) => a - b);
      outputTokens.set(key, { sampleCount: s.length, p10: percentile(s, 0.1), p50: percentile(s, 0.5), p90: percentile(s, 0.9) });
    }
    this.cached = {
      generatedAt: new Date(),
      source: "memory",
      windowHours: this.windowHours,
      recentWindowHours: Math.min(this.recentWindowHours, this.windowHours),
      models,
      outputTokens,
      truncationByCategory,
    };
    return this.cached;
  }

  start(): void {}
  async stop(): Promise<void> {}
}

interface CutOffSample {
  truncated: boolean;
  textToolCall: boolean;
  timestamp: number;
}

function push<T>(map: Map<string, T[]>, key: string, value: T, max: number) {
  let arr = map.get(key);
  if (!arr) map.set(key, (arr = []));
  arr.push(value);
  if (arr.length > max) arr.splice(0, arr.length - max);
}
