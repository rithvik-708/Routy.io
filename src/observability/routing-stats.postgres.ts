import {
  EMPTY_STATS,
  outputKey,
  PROVIDER_FAILURE_CODES,
  type ModelStats,
  type OutputTokenStats,
  type RoutingStatsSnapshot,
  type RoutingStatsSource,
} from "../core/routing/stats/routing-stats.js";
import type { DatabaseHandle } from "../database/client.js";
import type { Logger } from "./logger.js";

const failureCodes = [...PROVIDER_FAILURE_CODES];

/**
 * Historical aggregates computed by ONE grouped query per refresh (two in total,
 * per-model and per model+category), on a timer off the request path. Routing reads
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
      Array<{ model: string; n: number; ok: number; avg_lat: number | null; p50: number | null; p95: number | null; ttft: number | null; tps: number | null }>
    >`
      select resolved_model as model,
             count(*)::int as n,
             count(*) filter (where status = 'success')::int as ok,
             avg(latency_ms) filter (where status = 'success')::float8 as avg_lat,
             (percentile_cont(0.5) within group (order by latency_ms) filter (where status = 'success'))::float8 as p50,
             (percentile_cont(0.95) within group (order by latency_ms) filter (where status = 'success'))::float8 as p95,
             (percentile_cont(0.5) within group (order by ttft_ms) filter (where status = 'success' and ttft_ms is not null))::float8 as ttft,
             -- decode throughput: tokens after the first one arrived (streamed calls only), so TTFT is not counted twice
             (percentile_cont(0.5) within group (order by output_tokens * 1000.0 / (latency_ms - ttft_ms))
                filter (where status = 'success' and output_tokens > 0 and ttft_ms is not null and latency_ms > ttft_ms))::float8 as tps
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

    // Attempts that failed and were recovered by a fallback have no inference row of
    // their own; they are only in routing_decisions.fallback_chain. Count them as failures.
    const fbRows = await sql<Array<{ model: string; n: number }>>`
      select step->>'fromModel' as model, count(*)::int as n
      from routing_decisions rd, jsonb_array_elements(rd.fallback_chain) as step
      where rd.created_at > now() - make_interval(secs => ${secs})
      group by 1`;
    const fallbackFailures = new Map(fbRows.map((r) => [r.model, r.n]));

    const models = new Map<string, ModelStats>();
    for (const r of modelRows) {
      const n = r.n + (fallbackFailures.get(r.model) ?? 0);
      fallbackFailures.delete(r.model);
      models.set(r.model, {
        modelId: r.model,
        sampleCount: n,
        successRate: n > 0 ? r.ok / n : undefined,
        ...(r.avg_lat !== null ? { latencyAvgMs: r.avg_lat } : {}),
        ...(r.p50 !== null ? { latencyP50Ms: r.p50 } : {}),
        ...(r.p95 !== null ? { latencyP95Ms: r.p95 } : {}),
        ...(r.ttft !== null ? { ttftP50Ms: r.ttft } : {}),
        ...(r.tps !== null ? { outputTokensPerSec: r.tps } : {}),
      } as ModelStats);
    }
    for (const [model, n] of fallbackFailures) models.set(model, { modelId: model, sampleCount: n, successRate: 0 });
    const outputTokens = new Map<string, OutputTokenStats>();
    for (const r of outRows) outputTokens.set(outputKey(r.model, r.category), { sampleCount: r.n, p10: r.p10, p50: r.p50, p90: r.p90 });
    return { generatedAt: new Date(), source: "postgres", windowHours: this.opts.windowHours, models, outputTokens };
  }
}
