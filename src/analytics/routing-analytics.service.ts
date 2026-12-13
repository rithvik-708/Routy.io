import type { DatabaseHandle } from "../database/client.js";
import { ANALYTICS_CACHE_TTL_MS, analyticsWindow, splitDistributions, TtlCache, type Dist } from "./window.js";

export interface AnalyticsFilter {
  since?: Date | undefined;
  until?: Date | undefined;
  mode?: "intelligent" | "shadow" | undefined;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const DIST_COLUMNS = ["selected_model", "selected_provider", "task_category", "complexity", "strategy"] as const;
type DistColumn = (typeof DIST_COLUMNS)[number];
const cacheKey = (op: string, f: AnalyticsFilter) => JSON.stringify([op, f.since?.toISOString() ?? null, f.until?.toISOString() ?? null, f.mode ?? null]);

/**
 * Read-only routing analytics over routing_decisions (joined to nothing else:
 * actual outcome columns are copied into the decision row when the request ends).
 * Aggregations run in SQL with indexed time filters; no raw request data exists to leak.
 *
 * Bounded: the window may span at most MAX_ANALYTICS_WINDOW_DAYS; filters are only added
 * when set (no `$x is null or col = $x`, which hides the index from the planner); the
 * summary is two statements run concurrently (totals, and every distribution in one
 * GROUPING SETS scan); aggregate responses are cached for ANALYTICS_CACHE_TTL_MS.
 */
export class RoutingAnalyticsService {
  private readonly cache: TtlCache<unknown>;

  constructor(
    private readonly handle: DatabaseHandle,
    opts: { cacheTtlMs?: number } = {},
  ) {
    this.cache = new TtlCache(opts.cacheTtlMs ?? ANALYTICS_CACHE_TTL_MS);
  }

  private where(f: AnalyticsFilter) {
    const sql = this.handle.sql;
    const { since, until } = analyticsWindow(f);
    const mode = f.mode ?? null;
    return {
      since,
      until,
      mode,
      where: sql`created_at >= ${since}::timestamptz and created_at < ${until}::timestamptz ${mode ? sql`and mode = ${mode}` : sql``}`,
    };
  }

  summary(f: AnalyticsFilter) {
    return this.cache.get(cacheKey("summary", f), () => this.computeSummary(f)) as ReturnType<RoutingAnalyticsService["computeSummary"]>;
  }

  private async computeSummary(f: AnalyticsFilter) {
    const sql = this.handle.sql;
    const { since, until, mode, where } = this.where(f);
    const [[totals], distRows] = await Promise.all([
      sql<Array<Record<string, unknown>>>`
      select count(*)::int as total,
             count(*) filter (where mode = 'intelligent')::int as intelligent,
             count(*) filter (where mode = 'shadow')::int as shadow,
             count(*) filter (where inference_status = 'success')::int as succeeded,
             count(*) filter (where inference_status = 'error')::int as failed,
             count(*) filter (where inference_status = 'not_executed')::int as not_executed,
             count(*) filter (where fallback_occurred)::int as fallbacks,
             count(*) filter (where routing_error is not null)::int as routing_errors,
             count(*) filter (where cost_known = false)::int as unknown_pricing,
             count(*) filter (where cost_known is not null)::int as with_cost_info,
             avg(est_cost_usd)::float8 as avg_estimated_cost_usd,
             avg(actual_cost_usd)::float8 as avg_actual_cost_usd,
             count(actual_cost_usd)::int as actual_cost_samples,
             avg(decision_latency_ms)::float8 as avg_decision_latency_ms,
             (percentile_cont(0.5) within group (order by decision_latency_ms))::float8 as p50_decision_latency_ms,
             (percentile_cont(0.95) within group (order by decision_latency_ms))::float8 as p95_decision_latency_ms,
             count(*) filter (where mode = 'shadow' and shadow_agreement is not null)::int as shadow_compared,
             count(*) filter (where mode = 'shadow' and shadow_agreement)::int as shadow_agreed,
             avg(shadow_cost_delta_usd) filter (where mode = 'shadow')::float8 as shadow_avg_cost_delta_usd,
             avg(shadow_latency_delta_ms) filter (where mode = 'shadow')::float8 as shadow_avg_latency_delta_ms,
             avg(shadow_quality_delta) filter (where mode = 'shadow')::float8 as shadow_avg_quality_delta
      from routing_decisions where ${where}`,
      // Every distribution in one scan: one grouping set per column.
      sql<Array<Record<string, unknown>>>`
      select selected_model, selected_provider, task_category, complexity, strategy,
             grouping(selected_model)::int as g_selected_model, grouping(selected_provider)::int as g_selected_provider,
             grouping(task_category)::int as g_task_category, grouping(complexity)::int as g_complexity,
             grouping(strategy)::int as g_strategy, count(*)::int as count
      from routing_decisions where ${where}
      group by grouping sets ((selected_model), (selected_provider), (task_category), (complexity), (strategy))`,
    ]);
    const dist: Record<DistColumn, Dist> = splitDistributions(distRows, DIST_COLUMNS);
    const t = totals!;
    const total = Number(t["total"]);
    const rate = (n: unknown, d: number) => (d > 0 ? Number(n) / d : null);
    return {
      window: { since, until, mode },
      total_decisions: total,
      by_mode: { intelligent: t["intelligent"], shadow: t["shadow"] },
      inference_outcomes: { success: t["succeeded"], error: t["failed"], not_executed: t["not_executed"] },
      fallback_rate: rate(t["fallbacks"], total),
      routing_error_rate: rate(t["routing_errors"], total),
      unknown_pricing_rate: rate(t["unknown_pricing"], Number(t["with_cost_info"])),
      avg_estimated_cost_usd: num(t["avg_estimated_cost_usd"]),
      avg_actual_cost_usd: num(t["avg_actual_cost_usd"]),
      actual_cost_samples: t["actual_cost_samples"],
      decision_latency_ms: { avg: num(t["avg_decision_latency_ms"]), p50: num(t["p50_decision_latency_ms"]), p95: num(t["p95_decision_latency_ms"]) },
      model_selection: dist.selected_model,
      provider_selection: dist.selected_provider,
      task_categories: dist.task_category,
      complexity: dist.complexity,
      strategies: dist.strategy,
      shadow: {
        compared: t["shadow_compared"],
        agreement_rate: rate(t["shadow_agreed"], Number(t["shadow_compared"])),
        avg_estimated_cost_delta_usd: num(t["shadow_avg_cost_delta_usd"]),
        avg_estimated_latency_delta_ms: num(t["shadow_avg_latency_delta_ms"]),
        avg_quality_delta: num(t["shadow_avg_quality_delta"]),
        note: "Deltas are shadow-selected minus executed model, from pre-inference ESTIMATES (not measured outcomes).",
      },
      notes: [
        "Estimated costs are computed only for models with verified pricing; unknown pricing is never counted as zero.",
        "actual_cost_usd is Routy's estimate from provider-reported usage and list prices, not a billed amount.",
      ],
    };
  }

  models(f: AnalyticsFilter) {
    return this.cache.get(cacheKey("models", f), () => this.computeModels(f)) as ReturnType<RoutingAnalyticsService["computeModels"]>;
  }

  private async computeModels(f: AnalyticsFilter) {
    const sql = this.handle.sql;
    const { since, until, mode, where } = this.where(f);
    const rows = await sql<Array<Record<string, unknown>>>`
      select coalesce(executed_model, selected_model) as model,
             count(*)::int as decisions,
             count(*) filter (where selected_model = executed_model or mode = 'intelligent')::int as selected,
             count(*) filter (where inference_status = 'success')::int as succeeded,
             count(*) filter (where inference_status = 'error')::int as failed,
             count(*) filter (where fallback_occurred)::int as fallbacks,
             avg(latency_ms)::float8 as avg_latency_ms,
             (percentile_cont(0.95) within group (order by latency_ms))::float8 as p95_latency_ms,
             avg(input_tokens)::float8 as avg_input_tokens,
             avg(output_tokens)::float8 as avg_output_tokens,
             avg(est_output_tokens)::float8 as avg_estimated_output_tokens,
             avg(actual_cost_usd)::float8 as avg_actual_cost_usd,
             count(*) filter (where cost_known = false)::int as unknown_pricing
      from routing_decisions
      where ${where}
      group by 1 order by 2 desc limit 100`;
    return {
      window: { since, until, mode },
      data: rows.map((r) => ({
        model: r["model"],
        decisions: r["decisions"],
        succeeded: r["succeeded"],
        failed: r["failed"],
        fallbacks: r["fallbacks"],
        avg_latency_ms: num(r["avg_latency_ms"]),
        p95_latency_ms: num(r["p95_latency_ms"]),
        avg_input_tokens: num(r["avg_input_tokens"]),
        avg_output_tokens: num(r["avg_output_tokens"]),
        avg_estimated_output_tokens: num(r["avg_estimated_output_tokens"]),
        avg_actual_cost_usd: num(r["avg_actual_cost_usd"]),
        unknown_pricing: r["unknown_pricing"],
      })),
    };
  }

  /** Keyset pagination on id (descending). */
  async decisions(f: AnalyticsFilter & { limit: number; cursor?: number | undefined }) {
    const sql = this.handle.sql;
    const { where } = this.where(f);
    const cursor = f.cursor ?? null;
    const rows = await sql<Array<Record<string, unknown>>>`
      select id, decision_id, request_id, mode, strategy, requested_model, selected_model, selected_provider, executed_model,
             task_category, secondary_categories, classification_confidence, complexity, complexity_score, confidence,
             est_input_tokens, est_output_tokens, est_cost_usd, cost_known, est_latency_ms, quality_score, quality_source,
             predicted_correctness, predicted_output_tokens, predictor_version, candidates, reasons,
             decision_latency_ms, fallback_occurred, fallback_chain, routing_error,
             shadow_agreement, shadow_cost_delta_usd, shadow_latency_delta_ms, shadow_quality_delta,
             inference_status, http_status, error_code, input_tokens, output_tokens, actual_cost_usd, cost_status, latency_ms, api_format, created_at
      from routing_decisions
      where ${where} ${cursor !== null ? sql`and id < ${cursor}` : sql``}
      order by id desc
      limit ${f.limit + 1}`;
    const page = rows.slice(0, f.limit);
    const last = page[page.length - 1];
    return {
      object: "list",
      data: page.map((r) => ({ ...r, id: Number(r["id"]), est_cost_usd: num(r["est_cost_usd"]), actual_cost_usd: num(r["actual_cost_usd"]), shadow_cost_delta_usd: num(r["shadow_cost_delta_usd"]) })),
      has_more: rows.length > f.limit,
      next_cursor: rows.length > f.limit && last ? String(last["id"]) : null,
    };
  }
}
