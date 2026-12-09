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

/**
 * Historical aggregates computed by a few grouped queries per refresh (per model,
 * per model+category, and the fallback chain), on a timer off the request path. Routing reads
 * the last snapshot; a failed refresh keeps the previous one and is logged.
 */
export class PostgresRoutingStats implements RoutingStatsSource {
  readonly name = "postgres";
  private current: RoutingStatsSnapshot = { ...EMPTY_STATS, source: "postgres" };
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly logger: Logger,
    private readonly opts: { windowHours: number; refreshMs: number },
  ) {}

  snapshot(): RoutingStatsSnapshot {
    return this.current;
  }

  observe(): void {
    // Observations are already persisted by the telemetry sink; the next refresh picks them up.
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.opts.refreshMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight;
  }

  refresh(): Promise<void> {
    this.inFlight ??= this.load()
      .then((snap) => {
        this.current = snap;
      })
      .catch((err: unknown) => this.logger.warn({ err }, "routing stats refresh failed; keeping previous snapshot"))
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async load(): Promise<RoutingStatsSnapshot> {
    const secs = Math.round(this.opts.windowHours * 3600);
    const sql = this.handle.sql;
    const modelRows = await sql<
      Array<{
        model: string;
        n: number;
        ok: number;
        agent_ok: number;
        cut_off: number;
        avg_lat: number | null;
        p50: number | null;
        p95: number | null;
        ttft: number | null;
        tps: number | null;
        ttft_a: number | null;
        ttft_b: number | null;
        ttft_n: number;
      }>
    >`
      select resolved_model as model,
             count(*)::int as n,
             count(*) filter (where status = 'success')::int as ok,
             -- cut-off replies (isCutOffReply); rows written before request_had_tools existed are NULL and not counted
             count(*) filter (where status = 'success' and request_had_tools)::int as agent_ok,
             count(*) filter (where status = 'success' and request_had_tools and finish_reason = 'length' and tool_call_count = 0)::int as cut_off,
             avg(latency_ms) filter (where status = 'success')::float8 as avg_lat,
             (percentile_cont(0.5) within group (order by latency_ms) filter (where status = 'success'))::float8 as p50,
             (percentile_cont(0.95) within group (order by latency_ms) filter (where status = 'success'))::float8 as p95,
             (percentile_cont(0.5) within group (order by ttft_ms) filter (where status = 'success' and ttft_ms is not null))::float8 as ttft,
             -- decode throughput: tokens after the first one arrived (streamed calls only), so TTFT is not counted twice
             (percentile_cont(0.5) within group (order by output_tokens * 1000.0 / (latency_ms - ttft_ms))
                filter (where status = 'success' and output_tokens > 0 and ttft_ms is not null and latency_ms > ttft_ms))::float8 as tps,
             -- TTFT ~ a + b x prompt tokens (prefill grows with the prompt)
             regr_intercept(ttft_ms, input_tokens) filter (where status = 'success' and ttft_ms is not null and input_tokens is not null)::float8 as ttft_a,
             regr_slope(ttft_ms, input_tokens) filter (where status = 'success' and ttft_ms is not null and input_tokens is not null)::float8 as ttft_b,
             regr_count(ttft_ms, input_tokens) filter (where status = 'success' and ttft_ms is not null and input_tokens is not null)::int as ttft_n
      from inference_requests
      where created_at > now() - make_interval(secs => ${secs})
        and resolved_model is not null
        and not client_disconnected
        and (status = 'success' or error_code = any(${failureCodes}))
      group by resolved_model`;
    const outRows = await sql<Array<{ model: string; category: string; n: number; p10: number; p50: number; p90: number }>>`
      select ir.resolved_model as model, rd.task_category as category, count(*)::int as n,
             (percentile_cont(0.1) within group (order by ir.output_tokens))::float8 as p10,
             (percentile_cont(0.5) within group (order by ir.output_tokens))::float8 as p50,
             (percentile_cont(0.9) within group (order by ir.output_tokens))::float8 as p90
      from inference_requests ir
      join routing_decisions rd on rd.request_id = ir.request_id
      where ir.created_at > now() - make_interval(secs => ${secs})
        and ir.status = 'success' and ir.output_tokens is not null and rd.task_category is not null
      group by ir.resolved_model, rd.task_category`;
    const cutRows = await sql<Array<{ model: string; category: string; n: number; cut_off: number }>>`
      select ir.resolved_model as model, rd.task_category as category,
             count(*)::int as n,
             count(*) filter (where ir.finish_reason = 'length' and ir.tool_call_count = 0)::int as cut_off
      from inference_requests ir
      join routing_decisions rd on rd.request_id = ir.request_id
      where ir.created_at > now() - make_interval(secs => ${secs})
        and ir.status = 'success' and ir.request_had_tools and not ir.client_disconnected
        and ir.resolved_model is not null and rd.task_category is not null
      group by ir.resolved_model, rd.task_category`;

    // Attempts recovered by a fallback have no inference row of their own; they are only
    // in routing_decisions.fallback_chain. A provider failure counts against the success
    // rate; a cut-off reply that was discarded counts only towards the cut-off rate.
    const fbRows = await sql<Array<{ model: string; category: string | null; cut_off: boolean; n: number }>>`
      select step->>'fromModel' as model, rd.task_category as category,
             (step->>'errorCode') = ${LENGTH_TRUNCATION_CODE} as cut_off, count(*)::int as n
      from routing_decisions rd, jsonb_array_elements(rd.fallback_chain) as step
      where rd.created_at > now() - make_interval(secs => ${secs})
      group by 1, 2, 3`;
    const fallbackFailures = new Map<string, number>();
    const discardedByModel = new Map<string, number>();
    const discardedByCategory = new Map<string, number>();
    const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
    for (const r of fbRows) {
      if (!r.cut_off) {
        add(fallbackFailures, r.model, r.n);
        continue;
      }
      add(discardedByModel, r.model, r.n);
      if (r.category !== null) add(discardedByCategory, outputKey(r.model, r.category), r.n);
    }

    const models = new Map<string, ModelStats>();
    const cutOffOf = (model: string, agentOk: number, cutOff: number) => {
      const discarded = discardedByModel.get(model) ?? 0;
      discardedByModel.delete(model);
      return truncationStats(agentOk + discarded, cutOff + discarded);
    };
    for (const r of modelRows) {
      const n = r.n + (fallbackFailures.get(r.model) ?? 0);
      fallbackFailures.delete(r.model);
      const truncation = cutOffOf(r.model, r.agent_ok, r.cut_off);
      const fit = r.ttft_n >= 3 ? regressionOrNull(r.ttft_a, r.ttft_b, r.ttft_n) : null;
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
      const truncation = cutOffOf(model, 0, 0);
      models.set(model, { modelId: model, sampleCount: n, successRate: 0, ...(truncation ? { truncation } : {}) });
    }
    for (const [model, discarded] of discardedByModel) {
      models.set(model, { modelId: model, sampleCount: 0, truncation: truncationStats(discarded, discarded)! });
    }
    const truncationByCategory = new Map<string, TruncationStats>();
    for (const r of cutRows) {
      const key = outputKey(r.model, r.category);
      const discarded = discardedByCategory.get(key) ?? 0;
      discardedByCategory.delete(key);
      truncationByCategory.set(key, truncationStats(r.n + discarded, r.cut_off + discarded)!);
    }
    for (const [key, discarded] of discardedByCategory) truncationByCategory.set(key, truncationStats(discarded, discarded)!);
    const outputTokens = new Map<string, OutputTokenStats>();
    for (const r of outRows) outputTokens.set(outputKey(r.model, r.category), { sampleCount: r.n, p10: r.p10, p50: r.p50, p90: r.p90 });
    return { generatedAt: new Date(), source: "postgres", windowHours: this.opts.windowHours, models, outputTokens, truncationByCategory };
  }
}
