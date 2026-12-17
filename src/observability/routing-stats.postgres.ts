import { TOOL_CALL_AS_TEXT_CODE } from "../core/inference/text-tool-call.js";
import { LENGTH_TRUNCATION_CODE } from "../core/inference/truncation.js";
import {
  EMPTY_STATS,
  outputKey,
  PROVIDER_FAILURE_CODES,
  truncationStats,
  type ModelStats,
  type OutputTokenStats,
  type RoutingStatsSnapshot,
  type RoutingStatsSource,
  type TruncationStats,
  regressionOrNull,
} from "../core/routing/stats/routing-stats.js";
import type { DatabaseHandle } from "../database/client.js";
import type { Logger } from "./logger.js";

const failureCodes = [...PROVIDER_FAILURE_CODES];

type Discarded = { cut: number; text: number };
const addDiscarded = (m: Map<string, Discarded>, k: string, cut: number, text: number) => {
  const d = m.get(k) ?? { cut: 0, text: 0 };
  m.set(k, { cut: d.cut + cut, text: d.text + text });
};

type ModelRecentRow = { model: string; n: number; ok: number; avg_lat: number | null; p50: number | null; p95: number | null; ttft: number | null; tps: number | null; ttft_a: number | null; ttft_b: number | null; ttft_n: number; ttft_min: number | null; ttft_max: number | null; ttft_o: number | null };

/**
 * Long-window part: per-model cut-off counts, output-token priors, per-category cut-off rates,
 * and the per-model reliability rows used for models with too few recent calls.
 */
interface LongStats {
  modelRows: ModelRecentRow[];
  fallbackFailures: Map<string, number>;
  cutOffByModel: Map<string, { agentOk: number; cutOff: number; textToolCalls: number }>;
  /** Unusable replies discarded by the pre-response fallback: cut off, or a tool call written as text (R-54). */
  discardedByModel: Map<string, Discarded>;
  truncationByCategory: Map<string, TruncationStats>;
  outputTokens: Map<string, OutputTokenStats>;
}

export interface PostgresRoutingStatsOptions {
  /** Long window: output-length priors and cut-off rates (slow-moving, need many samples). */
  windowHours: number;
  /** How often the recent part is recomputed. */
  refreshMs: number;
  /**
   * Recent window: success rate and latency. Short, so a failure in the last hour moves
   * routing within minutes and an outage last week no longer depresses a model for days.
   * Defaults to min(6, windowHours).
   */
  recentWindowHours?: number;
  /** How often the long-window part is recomputed (default 15 min). */
  longRefreshMs?: number;
  /**
   * A model with fewer recent calls than this takes its success rate and latency from the
   * long window instead (low-traffic models would otherwise lose them). Default 5.
   */
  minSamples?: number;
  /** Routy Cloud: only this project's rows. Unset (selfhosted): every row. */
  projectId?: string;
  /**
   * Routy Cloud: no timer. snapshot() starts a background refresh when the last one is older
   * than refreshMs, so idle projects cost no queries. The caller never waits for it.
   */
  onDemand?: boolean;
}

const EMPTY_LONG: LongStats = {
  modelRows: [],
  fallbackFailures: new Map(),
  cutOffByModel: new Map(),
  discardedByModel: new Map(),
  truncationByCategory: new Map(),
  outputTokens: new Map(),
};

/**
 * Historical aggregates computed by a few grouped queries, on a timer off the request path.
 * Routing reads the last snapshot; a failed refresh keeps the previous one and is logged.
 *
 * Two windows:
 *   recent (recentWindowHours, every refreshMs): success rate, latency, TTFT, throughput,
 *     and attempts that failed before a fallback;
 *   long (windowHours, every longRefreshMs): output-token priors and cut-off rates.
 * Each minute's refresh therefore scans only the recent window; the long scan runs a few
 * times an hour. A model with fewer than minSamples recent calls takes its success rate and
 * latency from the long window, so a rarely used model keeps its history.
 *
 * A failed long scan keeps the previous long part and is retried after
 * min(longRefreshMs, 5 x refreshMs); the recent part still refreshes on every tick.
 */
export class PostgresRoutingStats implements RoutingStatsSource {
  readonly name = "postgres";
  private current: RoutingStatsSnapshot = { ...EMPTY_STATS, source: "postgres" };
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private long: LongStats | null = null;
  private longLoadedAt = 0;
  private fullRequested = false;
  private readonly recentHours: number;
  private readonly longRefreshMs: number;
  private readonly minSamples: number;
  private lastDemandAt = 0;

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly logger: Logger,
    private readonly opts: PostgresRoutingStatsOptions,
  ) {
    this.recentHours = Math.min(opts.recentWindowHours ?? 6, opts.windowHours);
    this.longRefreshMs = opts.longRefreshMs ?? 900_000;
    this.minSamples = opts.minSamples ?? 5;
  }

  snapshot(): RoutingStatsSnapshot {
    if (this.opts.onDemand && !this.inFlight && Date.now() - this.lastDemandAt >= this.opts.refreshMs) {
      this.lastDemandAt = Date.now();
      void this.tick();
    }
    return this.current;
  }

  /** `and <alias>.project_id = …` for a project's stats; nothing in selfhosted mode. */
  private scope(alias: "ir" | "rd") {
    const sql = this.handle.sql;
    return this.opts.projectId ? sql`and ${sql(`${alias}.project_id`)} = ${this.opts.projectId}` : sql``;
  }

  observe(): void {
    // Observations are already persisted by the telemetry sink; the next refresh picks them up.
  }

  start(): void {
    if (this.opts.onDemand) return;
    void this.refresh();
    this.timer = setInterval(() => void this.tick(), this.opts.refreshMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight;
  }

  /** Recompute everything now (startup, tests). Waits for a running recent-only refresh, then runs a full one. */
  async refresh(): Promise<void> {
    this.fullRequested = true;
    while (this.fullRequested) await this.run(true);
  }

  /** Timer: the recent part always, the long part when it is due. */
  private tick(): Promise<void> {
    return this.run(Date.now() - this.longLoadedAt >= this.longRefreshMs);
  }

  private run(withLong: boolean): Promise<void> {
    this.inFlight ??= (async () => {
      const full = withLong || this.fullRequested || !this.long;
      if (full) {
        this.fullRequested = false;
        try {
          this.long = await this.loadLong();
          this.longLoadedAt = Date.now();
        } catch (err) {
          // Keep the previous long part; the recent part still refreshes. Retry the long scan
          // sooner than longRefreshMs, but not on every tick.
          this.logger.warn({ err }, "routing stats: long-window refresh failed; keeping the previous one");
          this.longLoadedAt = Date.now() - this.longRefreshMs + Math.min(this.longRefreshMs, 5 * this.opts.refreshMs);
        }
      }
      this.current = await this.loadRecent(this.long ?? EMPTY_LONG);
    })()
      .catch((err: unknown) => this.logger.warn({ err }, "routing stats refresh failed; keeping previous snapshot"))
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async loadLong(): Promise<LongStats> {
    const secs = Math.round(this.opts.windowHours * 3600);
    const sql = this.handle.sql;
    const [modelRows, fbRows, cutModelRows, outRows, cutRows, discardRows] = await Promise.all([
      this.modelRows(secs),
      this.fallbackFailureRows(secs),
      sql<Array<{ model: string; agent_ok: number; cut_off: number; text_tool: number }>>`
      select resolved_model as model,
             -- cut-off replies (isCutOffReply); rows written before request_had_tools existed are NULL and not counted
             count(*) filter (where request_had_tools)::int as agent_ok,
             count(*) filter (where request_had_tools and finish_reason = 'length' and tool_call_count = 0)::int as cut_off,
             -- tool calls written as text (R-54)
             count(*) filter (where request_had_tools and tool_call_as_text)::int as text_tool
      from inference_requests ir
      where created_at > now() - make_interval(secs => ${secs}) ${this.scope("ir")}
        and resolved_model is not null and status = 'success' and not client_disconnected
      group by resolved_model`,
      sql<Array<{ model: string; category: string; n: number; p10: number; p50: number; p90: number }>>`
      select ir.resolved_model as model, rd.task_category as category, count(*)::int as n,
             (percentile_cont(0.1) within group (order by ir.output_tokens))::float8 as p10,
             (percentile_cont(0.5) within group (order by ir.output_tokens))::float8 as p50,
             (percentile_cont(0.9) within group (order by ir.output_tokens))::float8 as p90
      from inference_requests ir
      join routing_decisions rd on rd.request_id = ir.request_id
      where ir.created_at > now() - make_interval(secs => ${secs}) ${this.scope("ir")}
        and ir.status = 'success' and ir.output_tokens is not null and rd.task_category is not null
      group by ir.resolved_model, rd.task_category`,
      sql<Array<{ model: string; category: string; n: number; cut_off: number; text_tool: number }>>`
      select ir.resolved_model as model, rd.task_category as category,
             count(*)::int as n,
             count(*) filter (where ir.finish_reason = 'length' and ir.tool_call_count = 0)::int as cut_off,
             count(*) filter (where ir.tool_call_as_text)::int as text_tool
      from inference_requests ir
      join routing_decisions rd on rd.request_id = ir.request_id
      where ir.created_at > now() - make_interval(secs => ${secs}) ${this.scope("ir")}
        and ir.status = 'success' and ir.request_had_tools and not ir.client_disconnected
        and ir.resolved_model is not null and rd.task_category is not null
      group by ir.resolved_model, rd.task_category`,
      // Unusable replies discarded by the fallback (cut off, or a tool call written as text) have no inference row of their own.
      sql<Array<{ model: string; category: string | null; cut: number; text: number }>>`
      select step->>'fromModel' as model, rd.task_category as category,
             count(*) filter (where (step->>'errorCode') = ${LENGTH_TRUNCATION_CODE})::int as cut,
             count(*) filter (where (step->>'errorCode') = ${TOOL_CALL_AS_TEXT_CODE})::int as text
      from routing_decisions rd, jsonb_array_elements(rd.fallback_chain) as step
      where rd.created_at > now() - make_interval(secs => ${secs}) ${this.scope("rd")}
        and rd.fallback_occurred
        and (step->>'errorCode') in (${LENGTH_TRUNCATION_CODE}, ${TOOL_CALL_AS_TEXT_CODE})
      group by 1, 2`,
    ]);
    const discardedByModel = new Map<string, Discarded>();
    const discardedByCategory = new Map<string, Discarded>();
    for (const r of discardRows) {
      addDiscarded(discardedByModel, r.model, r.cut, r.text);
      if (r.category !== null) addDiscarded(discardedByCategory, outputKey(r.model, r.category), r.cut, r.text);
    }
    const truncationByCategory = new Map<string, TruncationStats>();
    for (const r of cutRows) {
      const key = outputKey(r.model, r.category);
      const d = discardedByCategory.get(key) ?? { cut: 0, text: 0 };
      discardedByCategory.delete(key);
      truncationByCategory.set(key, truncationStats(r.n + d.cut + d.text, r.cut_off + d.cut, r.text_tool + d.text)!);
    }
    for (const [key, d] of discardedByCategory) truncationByCategory.set(key, truncationStats(d.cut + d.text, d.cut, d.text)!);
    const outputTokens = new Map<string, OutputTokenStats>();
    for (const r of outRows) outputTokens.set(outputKey(r.model, r.category), { sampleCount: r.n, p10: r.p10, p50: r.p50, p90: r.p90 });
    return {
      modelRows,
      fallbackFailures: new Map(fbRows.map((r) => [r.model, r.n])),
      cutOffByModel: new Map(cutModelRows.map((r) => [r.model, { agentOk: r.agent_ok, cutOff: r.cut_off, textToolCalls: r.text_tool }])),
      discardedByModel,
      truncationByCategory,
      outputTokens,
    };
  }

  /**
   * Per-model reliability and latency over the last `secs` seconds.
   *
   * Timing is the model's own (R-47): the served attempt's generation time and time to first
   * token (attempt_ttft_ms), not what the client waited, which includes attempts that failed
   * before a fallback. Rows written before attempt_ttft_ms existed use ttft_ms. Attempts that
   * timed out before a fallback served the request are latency samples of the model that timed
   * out, with the time they took (their failure is counted by fallbackFailureRows).
   */
  private modelRows(secs: number) {
    return this.handle.sql<ModelRecentRow[]>`
      with calls as (
        select resolved_model as model, status, error_code,
               coalesce(generation_ms, latency_ms) as lat,
               coalesce(attempt_ttft_ms, ttft_ms) as ttft,
               output_tokens, input_tokens, true as is_row
        from inference_requests ir
        where created_at > now() - make_interval(secs => ${secs}) ${this.scope("ir")}
          and resolved_model is not null
          and not client_disconnected
          and (status = 'success' or error_code = any(${failureCodes}))
        union all
        select step->>'fromModel', 'error', 'provider_timeout', (step->>'latencyMs')::int, null, null, null, false
        from routing_decisions rd, jsonb_array_elements(rd.fallback_chain) as step
        where rd.created_at > now() - make_interval(secs => ${secs}) ${this.scope("rd")}
          and rd.fallback_occurred
          and (step->>'errorCode') = 'provider_timeout'
          and (step->>'latencyMs') is not null
      )
      select model,
             count(*) filter (where is_row)::int as n,
             count(*) filter (where status = 'success')::int as ok,
             -- latency: successes and provider timeouts (a model that times out is slow, not only unreliable)
             avg(lat) filter (where status = 'success' or error_code = 'provider_timeout')::float8 as avg_lat,
             (percentile_cont(0.5) within group (order by lat) filter (where status = 'success' or error_code = 'provider_timeout'))::float8 as p50,
             (percentile_cont(0.95) within group (order by lat) filter (where status = 'success' or error_code = 'provider_timeout'))::float8 as p95,
             (percentile_cont(0.5) within group (order by ttft) filter (where status = 'success' and ttft is not null))::float8 as ttft,
             -- decode throughput: tokens after the first one arrived (streamed calls only), so TTFT is not counted twice
             (percentile_cont(0.5) within group (order by output_tokens * 1000.0 / (lat - ttft))
                filter (where status = 'success' and output_tokens > 0 and ttft is not null and lat > ttft))::float8 as tps,
             -- TTFT ~ a + b x prompt tokens (prefill grows with the prompt)
             regr_intercept(ttft, input_tokens) filter (where status = 'success' and ttft is not null and input_tokens is not null)::float8 as ttft_a,
             regr_slope(ttft, input_tokens) filter (where status = 'success' and ttft is not null and input_tokens is not null)::float8 as ttft_b,
             regr_count(ttft, input_tokens) filter (where status = 'success' and ttft is not null and input_tokens is not null)::int as ttft_n,
             min(input_tokens) filter (where status = 'success' and ttft is not null and input_tokens is not null)::float8 as ttft_min,
             max(input_tokens) filter (where status = 'success' and ttft is not null and input_tokens is not null)::float8 as ttft_max,
             -- slope of the fit through the origin (used when the intercept comes out negative)
             (sum(input_tokens::float8 * ttft) filter (where status = 'success' and ttft is not null and input_tokens is not null)
               / nullif(sum(input_tokens::float8 * input_tokens) filter (where status = 'success' and ttft is not null and input_tokens is not null), 0))::float8 as ttft_o
      from calls
      group by model`;
  }

    // Attempts that failed before a fallback have no inference row of their own: they count
    // against the success rate. Only decisions with a fallback have steps to expand. A step
    // without an errorCode is a failure too (is distinct from, not <>, which drops NULL).
  private fallbackFailureRows(secs: number) {
    return this.handle.sql<Array<{ model: string; n: number }>>`
      select step->>'fromModel' as model, count(*)::int as n
      from routing_decisions rd, jsonb_array_elements(rd.fallback_chain) as step
      where rd.created_at > now() - make_interval(secs => ${secs}) ${this.scope("rd")}
        and rd.fallback_occurred
        and (step->>'errorCode') is distinct from ${LENGTH_TRUNCATION_CODE}
        -- a discarded tool call written as text is evidence about the reply's quality (R-54), not a provider failure
        and (step->>'errorCode') is distinct from ${TOOL_CALL_AS_TEXT_CODE}
        -- a 429 is per API key, not evidence about the model
        and (step->>'errorKind') is distinct from 'rate_limit'
      group by 1`;
  }

  private async loadRecent(long: LongStats): Promise<RoutingStatsSnapshot> {
    const secs = Math.round(this.recentHours * 3600);
    const [recentRows, recentFb] = await Promise.all([this.modelRows(secs), this.fallbackFailureRows(secs)]);
    // Low-traffic models: fewer than minSamples recent calls (fallback failures included) →
    // their long-window row, so they keep a success rate and latency.
    const recentN = new Map<string, number>();
    for (const r of recentRows) recentN.set(r.model, r.n);
    for (const r of recentFb) recentN.set(r.model, (recentN.get(r.model) ?? 0) + r.n);
    const useLong = (model: string) => (recentN.get(model) ?? 0) < this.minSamples;
    const longRows = new Map(long.modelRows.map((r) => [r.model, r]));
    const modelRows = recentRows.filter((r) => !useLong(r.model) || !longRows.has(r.model));
    const fbRows = recentFb.filter((r) => !useLong(r.model) || !(longRows.has(r.model) || long.fallbackFailures.has(r.model)));
    const taken = new Set([...modelRows.map((r) => r.model), ...fbRows.map((r) => r.model)]);
    for (const r of long.modelRows) if (useLong(r.model) && !taken.has(r.model)) modelRows.push(r);
    for (const [model, n] of long.fallbackFailures) if (useLong(model) && !taken.has(model)) fbRows.push({ model, n });
    const fallbackFailures = new Map(fbRows.map((r) => [r.model, r.n]));
    const discarded = new Map(long.discardedByModel);
    const cutOffOf = (model: string) => {
      const c = long.cutOffByModel.get(model) ?? { agentOk: 0, cutOff: 0, textToolCalls: 0 };
      const d = discarded.get(model) ?? { cut: 0, text: 0 };
      discarded.delete(model);
      return truncationStats(c.agentOk + d.cut + d.text, c.cutOff + d.cut, c.textToolCalls + d.text);
    };

    const models = new Map<string, ModelStats>();
    for (const r of modelRows) {
      const n = r.n + (fallbackFailures.get(r.model) ?? 0);
      fallbackFailures.delete(r.model);
      const truncation = cutOffOf(r.model);
      const fit = r.ttft_n >= 3 ? regressionOrNull(r.ttft_a, r.ttft_b, r.ttft_n, { min: r.ttft_min, max: r.ttft_max, originSlope: r.ttft_o }) : null;
      models.set(r.model, {
        ...(fit ? { ttftByInput: fit } : {}),
        modelId: r.model,
        sampleCount: n,
        successRate: n > 0 ? r.ok / n : undefined,
        ...(r.avg_lat !== null ? { latencyAvgMs: r.avg_lat } : {}),
        ...(r.p50 !== null ? { latencyP50Ms: r.p50 } : {}),
        ...(r.p95 !== null ? { latencyP95Ms: r.p95 } : {}),
        ...(r.ttft !== null ? { ttftP50Ms: r.ttft } : {}),
        ...(r.tps !== null ? { outputTokensPerSec: r.tps } : {}),
        ...(truncation ? { truncation } : {}),
      } as ModelStats);
    }
    for (const [model, n] of fallbackFailures) {
      const truncation = cutOffOf(model);
      models.set(model, { modelId: model, sampleCount: n, successRate: 0, ...(truncation ? { truncation } : {}) });
    }
    // Models with only long-window cut-off evidence (no recent calls).
    for (const model of new Set([...long.cutOffByModel.keys(), ...discarded.keys()])) {
      if (models.has(model)) continue;
      const truncation = cutOffOf(model);
      if (truncation) models.set(model, { modelId: model, sampleCount: 0, truncation });
    }
    return {
      generatedAt: new Date(),
      source: "postgres",
      windowHours: this.opts.windowHours,
      recentWindowHours: this.recentHours,
      models,
      outputTokens: long.outputTokens,
      truncationByCategory: long.truncationByCategory,
    };
  }
}
