import type { DatabaseHandle } from "../database/client.js";
import { nextUtcMidnight, utcDay } from "../cloud/day.js";
import { limitState, type LimitState } from "../cloud/limits.js";
import { effectiveDailyRequestLimit, type Plan } from "../cloud/plans.js";

/**
 * Per-project numbers for the dashboard (contract C12), from the telemetry schema. Every query
 * filters by project_id; names and limits come from the control schema (read only). Responses
 * are the contract's JSON, so the routes only validate parameters.
 *
 * All queries run on the analytics pool with its statement timeout, so a heavy one never takes
 * a connection from the request path.
 */

export const OVERVIEW_WINDOWS = ["24h", "7d", "30d"] as const;
export type OverviewWindow = (typeof OVERVIEW_WINDOWS)[number];

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Groups listed at most (clients choose model names and tags, so both are unbounded). */
const MAX_GROUPS = 100;
const MAX_MOVES = 5;
const ADMIN_TOP = 200;

type Row = Record<string, unknown>;
const n = (v: unknown): number => Number(v ?? 0);
const nOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
/** USD with at most 6 decimals; never -0. */
const usd = (v: unknown): number => Math.round(n(v) * 1e6) / 1e6 + 0;
const usdOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : usd(v));
const ms = (v: unknown): number | null => (v === null || v === undefined ? null : Math.round(Number(v)));
const ratio = (a: number, b: number): number => (b > 0 ? Math.round((a / b) * 1e6) / 1e6 : 0);
const iso = (v: unknown): string => (v instanceof Date ? v : new Date(String(v))).toISOString();
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));

/** The window's whole buckets, the current (partial) one last: 24 hours, or 7 or 30 UTC days. */
export function overviewWindow(window: OverviewWindow, now: number): { from: number; to: number; bucket: "hour" | "day"; buckets: number[] } {
  const [bucket, size, count] = window === "24h" ? (["hour", HOUR_MS, 24] as const) : (["day", DAY_MS, window === "7d" ? 7 : 30] as const);
  const current = Math.floor(now / size) * size;
  const buckets = Array.from({ length: count }, (_, i) => current - (count - 1 - i) * size);
  return { from: buckets[0]!, to: now, bucket, buckets };
}

export interface RequestsQuery {
  limit: number;
  cursor?: { createdAt: string; id: number } | undefined;
  environmentId?: string | undefined;
  model?: string | undefined;
  status?: "success" | "error" | undefined;
  tag?: string | undefined;
}

/** The opaque cursor: the last row's `created_at,id` (microseconds kept, so no row is skipped or repeated). */
export const encodeCursor = (createdAt: string, id: number): string => Buffer.from(`${createdAt},${id}`).toString("base64url");

export function decodeCursor(cursor: string): { createdAt: string; id: number } | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z),(\d{1,18})$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  return m && !Number.isNaN(Date.parse(m[1]!)) ? { createdAt: m[1]!, id: Number(m[2]) } : null;
}

export class CloudAnalyticsService {
  constructor(
    private readonly handle: DatabaseHandle,
    private readonly now: () => number = Date.now,
  ) {}

  private get sql() {
    return this.handle.sql;
  }

  today(): string {
    return utcDay(this.now());
  }

  /** C12 #3. */
  async usage(projectId: string, day: string) {
    const sql = this.sql;
    const [envRows, eventRows, limit] = await Promise.all([
      sql<Row[]>`
        select u.environment_id, e.name as environment,
               u.requests, u.analysed_requests, u.unanalysed_requests, u.blocked_requests, u.cost_usd, u.input_tokens, u.output_tokens
        from project_usage_daily u
        left join control.environments e on e.id = u.environment_id
        where u.project_id = ${projectId} and u.day = ${day}::date
        order by array_position(array['production','staging','development'], e.name), u.environment_id`,
      sql<Row[]>`select kind, occurred_at from project_limit_events where project_id = ${projectId} and day = ${day}::date`,
      this.limitOf(projectId),
    ]);
    const sum = (key: string) => envRows.reduce((s, r) => s + n(r[key]), 0);
    const eventAt = (kind: string) => isoOrNull(eventRows.find((r) => r["kind"] === kind)?.["occurred_at"]);
    const requests = sum("requests");
    return {
      project_id: projectId,
      day,
      limit,
      requests,
      analysed_requests: sum("analysed_requests"),
      unanalysed_requests: sum("unanalysed_requests"),
      blocked_requests: sum("blocked_requests"),
      cost_usd: usd(sum("cost_usd")),
      input_tokens: sum("input_tokens"),
      output_tokens: sum("output_tokens"),
      state: limitState(requests, limit),
      warning_at: eventAt("warning"),
      exceeded_at: eventAt("exceeded"),
      blocked_at: eventAt("blocked"),
      resets_at: new Date(nextUtcMidnight(Date.parse(`${day}T00:00:00Z`))).toISOString(),
      // An environment row always exists while its project does; without one there is no name to give.
      by_environment: envRows
        .filter((r) => r["environment"] !== null)
        .map((r) => ({
          environment_id: r["environment_id"],
          environment: r["environment"],
          requests: n(r["requests"]),
          unanalysed_requests: n(r["unanalysed_requests"]),
          cost_usd: usd(r["cost_usd"]),
        })),
    };
  }

  /** The project's effective daily limit (C8); null for none, and for an unknown project. */
  private async limitOf(projectId: string): Promise<number | null> {
    const [row] = await this.sql<{ daily_request_limit: number | null; effective_plan: Plan }[]>`
      select p.daily_request_limit, ep.effective_plan
      from control.projects p join control.org_effective_plan ep on ep.org_id = p.org_id
      where p.id = ${projectId}`;
    return row ? effectiveDailyRequestLimit(row.effective_plan, row.daily_request_limit) : null;
  }

  /** C12 #4. */
  async overview(projectId: string, window: OverviewWindow, environmentId?: string) {
    const sql = this.sql;
    const w = overviewWindow(window, this.now());
    const [from, to] = [new Date(w.from).toISOString(), new Date(w.to).toISOString()];
    const scope = sql`project_id = ${projectId} ${environmentId ? sql`and environment_id = ${environmentId}` : sql``}`;
    const inWindow = sql`${scope} and created_at >= ${from}::timestamptz and created_at <= ${to}::timestamptz`;
    const [[totals], series, models, tags, [tagged], [shadow], moves, [routing], [daily]] = await Promise.all([
      sql<Row[]>`
        select count(*) as requests, count(*) filter (where status = 'error') as errors,
               sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens, sum(cached_input_tokens) as cached_input_tokens,
               sum(estimated_cost_usd) as cost_usd,
               -- tokens were used, but the model has no verified price
               count(*) filter (where cost_status = 'pricing_unknown' and usage_source = 'provider') as unpriced,
               percentile_cont(0.5) within group (order by latency_ms) as p50, percentile_cont(0.95) within group (order by latency_ms) as p95
        from inference_requests where ${inWindow}`,
      sql<Row[]>`
        select date_trunc(${w.bucket}, created_at at time zone 'UTC') at time zone 'UTC' as t,
               count(*) as requests, count(*) filter (where status = 'error') as errors, sum(estimated_cost_usd) as cost_usd
        from inference_requests where ${inWindow} group by 1`,
      sql<Row[]>`
        select resolved_model as model, provider_id as provider, count(*) as requests, count(*) filter (where status = 'error') as errors,
               sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens, sum(cached_input_tokens) as cached_input_tokens,
               sum(estimated_cost_usd) as cost_usd, bool_and(cost_status <> 'pricing_unknown') as priced,
               percentile_cont(0.5) within group (order by latency_ms) as p50
        from inference_requests where ${inWindow} and resolved_model is not null
        group by resolved_model, provider_id
        order by sum(estimated_cost_usd) desc nulls last, count(*) desc, resolved_model limit ${MAX_GROUPS}`,
      sql<Row[]>`
        select tag, count(*) as requests, sum(estimated_cost_usd) as cost_usd
        from inference_requests where ${inWindow} and tag is not null
        group by tag order by sum(estimated_cost_usd) desc nulls last, count(*) desc, tag limit ${MAX_GROUPS}`,
      sql<Row[]>`select count(*) as requests, sum(estimated_cost_usd) as cost_usd from inference_requests where ${inWindow} and tag is null`,
      // Stored with each decision: the request's own tokens priced at both models (shadow-delta.ts).
      sql<Row[]>`
        select count(*) as decisions, count(*) filter (where shadow_agreement = false) as would_switch,
               -sum(shadow_cost_delta_usd) filter (where shadow_agreement = false and shadow_cost_delta_usd < 0) as saving,
               sum(actual_cost_usd) as cost
        from routing_decisions where ${inWindow} and mode = 'shadow'`,
      sql<Row[]>`
        select executed_model as "from", selected_model as "to", count(*) as requests,
               -sum(shadow_cost_delta_usd) filter (where shadow_cost_delta_usd < 0) as saving
        from routing_decisions where ${inWindow} and mode = 'shadow' and shadow_agreement = false and executed_model is not null and selected_model is not null
        group by executed_model, selected_model
        having sum(shadow_cost_delta_usd) filter (where shadow_cost_delta_usd < 0) < 0
        order by saving desc, executed_model, selected_model limit ${MAX_MOVES}`,
      sql<Row[]>`
        select count(*) filter (where inference_status <> 'not_executed') as routed,
               -- a named model that another one served (mode auto): the difference was stored like a shadow delta
               count(*) filter (where mode = 'routed' and shadow_agreement = false) as other_model,
               count(*) filter (where fallback_occurred) as fallbacks,
               -sum(shadow_cost_delta_usd) filter (where mode = 'routed') as saving
        from routing_decisions where ${inWindow} and mode in ('intelligent', 'routed')`,
      // Whole UTC days that overlap the window: the aggregates have no finer grain.
      sql<Row[]>`
        select sum(unanalysed_requests) as unanalysed, sum(proxied_requests) as proxied, sum(unanalysed_cost_usd) as cost_usd
        from project_usage_daily where ${scope} and day between ${utcDay(w.from)}::date and ${utcDay(w.to)}::date`,
    ]);
    const bySeries = new Map(series.map((r) => [Date.parse(iso(r["t"])), r]));
    const requests = n(totals?.["requests"]);
    const saving = usd(shadow?.["saving"]);
    const cost = usd(totals?.["cost_usd"]);
    return {
      window: { from, to, bucket: w.bucket },
      totals: {
        requests,
        errors: n(totals?.["errors"]),
        input_tokens: n(totals?.["input_tokens"]),
        output_tokens: n(totals?.["output_tokens"]),
        cached_input_tokens: n(totals?.["cached_input_tokens"]),
        cost_usd: cost,
        unpriced_requests: n(totals?.["unpriced"]),
        p50_latency_ms: ms(totals?.["p50"]),
        p95_latency_ms: ms(totals?.["p95"]),
      },
      series: w.buckets.map((t) => {
        const r = bySeries.get(t);
        return { t: new Date(t).toISOString(), requests: n(r?.["requests"]), errors: n(r?.["errors"]), cost_usd: usd(r?.["cost_usd"]) };
      }),
      by_model: models.map((r) => ({
        model: r["model"],
        provider: r["provider"],
        requests: n(r["requests"]),
        input_tokens: n(r["input_tokens"]),
        output_tokens: n(r["output_tokens"]),
        cached_input_tokens: n(r["cached_input_tokens"]),
        cost_usd: usd(r["cost_usd"]),
        priced: r["priced"] === true,
        p50_latency_ms: ms(r["p50"]),
        error_rate: ratio(n(r["errors"]), n(r["requests"])),
      })),
      by_tag:
        requests === 0
          ? []
          : [
              ...tags.map((r) => ({ tag: r["tag"] as string | null, requests: n(r["requests"]), cost_usd: usd(r["cost_usd"]) })),
              { tag: null, requests: n(tagged?.["requests"]), cost_usd: usd(tagged?.["cost_usd"]) },
            ],
      shadow: {
        decisions: n(shadow?.["decisions"]),
        would_switch: n(shadow?.["would_switch"]),
        estimated_saving_usd: saving,
        estimated_saving_pct: ratio(saving, n(shadow?.["cost"])),
        basis: "estimate",
        top_moves: moves.map((r) => ({ from: r["from"], to: r["to"], requests: n(r["requests"]), estimated_saving_usd: usd(r["saving"]) })),
      },
      routing: {
        routed_requests: n(routing?.["routed"]),
        served_other_model: n(routing?.["other_model"]),
        fallbacks: n(routing?.["fallbacks"]),
        saving_usd: usd(routing?.["saving"]),
        basis: "measured",
      },
      unanalysed_requests: n(daily?.["unanalysed"]),
      unanalysed_cost_usd: usd(daily?.["cost_usd"]),
      proxied_requests: n(daily?.["proxied"]),
    };
  }

  /** C12 #5. Analysed requests only: the others have no row. Newest first. */
  async requests(projectId: string, q: RequestsQuery) {
    const sql = this.sql;
    const rows = await sql<Row[]>`
      select r.id, to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
             r.request_id, r.created_at, r.environment_id, e.name as environment, r.api_key_id, r.requested_model, r.resolved_model, r.provider_id,
             r.status, r.http_status, r.error_code, r.streaming, r.api_format, r.input_tokens, r.output_tokens, r.cached_input_tokens,
             r.estimated_cost_usd, r.latency_ms, r.ttft_ms, r.tag,
             d.mode as decision_mode, d.selected_model, d.shadow_cost_delta_usd
      from inference_requests r
      join control.environments e on e.id = r.environment_id
      left join routing_decisions d on d.request_id = r.request_id and d.project_id = r.project_id
      where r.project_id = ${projectId}
        ${q.environmentId ? sql`and r.environment_id = ${q.environmentId}` : sql``}
        ${q.model !== undefined ? sql`and (r.resolved_model = ${q.model} or r.requested_model = ${q.model})` : sql``}
        ${q.status ? sql`and r.status = ${q.status}` : sql``}
        ${q.tag !== undefined ? sql`and r.tag = ${q.tag}` : sql``}
        ${q.cursor ? sql`and (r.created_at, r.id) < (${q.cursor.createdAt}::timestamptz, ${q.cursor.id}::bigint)` : sql``}
      -- nulls last: the order of inference_requests_project_created_idx
      order by r.created_at desc nulls last, r.id desc
      limit ${q.limit + 1}`;
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => {
        const shadow = r["decision_mode"] === "shadow";
        const delta = usdOrNull(r["shadow_cost_delta_usd"]);
        return {
          request_id: r["request_id"],
          created_at: iso(r["created_at"]),
          environment_id: r["environment_id"],
          environment: r["environment"],
          api_key_id: r["api_key_id"],
          requested_model: r["requested_model"],
          served_model: r["resolved_model"],
          provider: r["provider_id"],
          mode: requestMode(r["decision_mode"]),
          status: r["status"],
          http_status: n(r["http_status"]),
          error_code: r["error_code"],
          streaming: r["streaming"],
          api_format: r["api_format"],
          input_tokens: nOrNull(r["input_tokens"]),
          output_tokens: nOrNull(r["output_tokens"]),
          cached_input_tokens: nOrNull(r["cached_input_tokens"]),
          cost_usd: usdOrNull(r["estimated_cost_usd"]),
          priced: r["estimated_cost_usd"] !== null,
          latency_ms: n(r["latency_ms"]),
          ttft_ms: nOrNull(r["ttft_ms"]),
          tag: r["tag"],
          shadow_model: shadow ? r["selected_model"] : null,
          shadow_saving_usd: shadow && delta !== null ? 0 - delta : null,
        };
      }),
      next_cursor: rows.length > q.limit && last ? encodeCursor(last["cursor_at"] as string, n(last["id"])) : null,
    };
  }

  /** C12 #6. */
  async keysUsage(projectId: string) {
    const rows = await this.sql<Row[]>`
      select key_id, max(last_used_at) as last_used_at, sum(requests) filter (where day = ${this.today()}::date) as today
      from api_key_usage_daily where project_id = ${projectId}
      group by key_id order by max(last_used_at) desc, key_id`;
    return { keys: rows.map((r) => ({ key_id: r["key_id"], last_used_at: iso(r["last_used_at"]), requests_today: n(r["today"]) })) };
  }

  /** C12 #7: recorded here; the retention job deletes the rows within the hour. Asking again asks again. */
  async requestPurge(projectId: string): Promise<void> {
    await this.sql`
      insert into project_purges (project_id, requested_at) values (${projectId}, ${new Date(this.now()).toISOString()}::timestamptz)
      on conflict (project_id) do update set requested_at = excluded.requested_at, done_at = null`;
  }

  /** C12 #8. */
  async adminUsage(day: string) {
    const rows = await this.sql<Row[]>`
      select u.*, p.daily_request_limit, ep.effective_plan
      from (
        select project_id, sum(requests) as requests, sum(unanalysed_requests) as unanalysed, sum(blocked_requests) as blocked, sum(cost_usd) as cost_usd
        from project_usage_daily where day = ${day}::date
        group by project_id order by sum(requests) desc, project_id limit ${ADMIN_TOP}
      ) u
      left join control.projects p on p.id = u.project_id
      left join control.org_effective_plan ep on ep.org_id = p.org_id
      order by u.requests desc, u.project_id`;
    return {
      day,
      projects: rows.map((r) => {
        const limit = r["effective_plan"] ? effectiveDailyRequestLimit(r["effective_plan"] as Plan, nOrNull(r["daily_request_limit"])) : null;
        const state: LimitState = limitState(n(r["requests"]), limit);
        return { project_id: r["project_id"], requests: n(r["requests"]), unanalysed_requests: n(r["unanalysed"]), blocked_requests: n(r["blocked"]), cost_usd: usd(r["cost_usd"]), state };
      }),
    };
  }
}

/** C12 #5: the mode a request ran in, from its routing decision (none = passthrough). */
function requestMode(decision: unknown): "fixed" | "shadow" | "routed" | "passthrough" {
  if (decision === null || decision === undefined) return "passthrough";
  return decision === "fixed" || decision === "shadow" ? decision : "routed";
}
