import type { DatabaseHandle } from "../database/client.js";
import { rowToState } from "../core/sessions/session-store.postgres.js";

export interface SessionFilter {
  since?: Date | undefined;
  until?: Date | undefined;
}

export interface SessionListFilter extends SessionFilter {
  status?: "active" | "expired" | "terminated" | undefined;
  model?: string | undefined;
  affinity?: "strict" | "adaptive" | "disabled" | undefined;
  limit: number;
  cursor?: number | undefined;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/**
 * Session-level analytics over routing_sessions (aggregates), joined with
 * routing_decisions / inference_requests on session_id for per-request detail.
 * Read-only, raw SQL, structured telemetry only.
 */
export class SessionAnalyticsService {
  constructor(private readonly handle: DatabaseHandle) {}

  private range(f: SessionFilter) {
    const until = f.until ?? new Date(Date.now() + 60_000);
    const since = f.since ?? new Date(until.getTime() - 30 * 86_400_000);
    // postgres-js v4 needs timestamps as strings here.
    return { since: since.toISOString(), until: until.toISOString() };
  }

  async summary(f: SessionFilter) {
    const sql = this.handle.sql;
    const { since, until } = this.range(f);
    const [a] = await sql`
      select
        count(*)::int as total,
        count(*) filter (where status = 'active')::int as active,
        count(*) filter (where status = 'expired')::int as expired,
        count(*) filter (where status = 'terminated')::int as terminated,
        avg(request_count)::float8 as avg_requests,
        avg(extract(epoch from (last_activity_at - created_at)) * 1000)::float8 as avg_duration_ms,
        percentile_cont(0.5) within group (order by extract(epoch from (last_activity_at - created_at)) * 1000)::float8 as p50_duration_ms,
        avg(model_switches)::float8 as avg_model_switches,
        avg(forced_switches)::float8 as avg_forced_switches,
        count(*) filter (where model_switches > 0)::int as sessions_with_switches,
        count(*) filter (where error_count > 0)::int as sessions_with_errors,
        coalesce(sum(error_count), 0)::bigint as errors,
        coalesce(sum(completed_count), 0)::bigint as completed_requests,
        coalesce(sum(fallback_count), 0)::bigint as fallbacks,
        coalesce(sum(tool_call_count), 0)::bigint as tool_calls,
        coalesce(sum(total_input_tokens), 0)::bigint as input_tokens,
        coalesce(sum(total_output_tokens), 0)::bigint as output_tokens,
        coalesce(sum(total_reasoning_tokens), 0)::bigint as reasoning_tokens
      from routing_sessions
      where created_at >= ${since}::timestamptz and created_at < ${until}::timestamptz`;
    const dist = async (col: string) =>
      (await sql`
        select coalesce(${sql(col)}, 'none') as key, count(*)::int as count from routing_sessions
        where created_at >= ${since}::timestamptz and created_at < ${until}::timestamptz
        group by 1 order by 2 desc, 1 limit 50`).map((r) => ({ key: String(r["key"]), count: Number(r["count"]) }));
    const total = Number(a!["total"]);
    const completedReq = Number(a!["completed_requests"]);
    return {
      window: { since, until },
      total_sessions: total,
      active_sessions: Number(a!["active"]),
      completed_sessions: Number(a!["expired"]) + Number(a!["terminated"]),
      by_status: { active: Number(a!["active"]), expired: Number(a!["expired"]), terminated: Number(a!["terminated"]) },
      avg_requests_per_session: round(num(a!["avg_requests"])),
      avg_session_duration_ms: round(num(a!["avg_duration_ms"])),
      p50_session_duration_ms: round(num(a!["p50_duration_ms"])),
      avg_model_switches: round(num(a!["avg_model_switches"])),
      avg_forced_switches: round(num(a!["avg_forced_switches"])),
      sessions_with_switches: Number(a!["sessions_with_switches"]),
      /** Share of sessions with at least one failed request (client disconnects excluded). */
      session_failure_rate: total ? round(Number(a!["sessions_with_errors"]) / total) : null,
      request_error_rate: completedReq ? round(Number(a!["errors"]) / completedReq) : null,
      fallbacks: Number(a!["fallbacks"]),
      tool_calls: Number(a!["tool_calls"]),
      tokens: { input: Number(a!["input_tokens"]), output: Number(a!["output_tokens"]), reasoning: Number(a!["reasoning_tokens"]) },
      affinity: await dist("affinity_mode"),
      current_models: await dist("current_model"),
      sources: await dist("source"),
      phases: await dist("current_phase"),
      notes: [
        "Duration is last activity minus creation. Active sessions are still running.",
        "Token totals count provider-reported usage only; monetary cost is not aggregated here (pricing may be unknown).",
      ],
    };
  }

  async list(f: SessionListFilter) {
    const sql = this.handle.sql;
    const { since, until } = this.range(f);
    const rows = await sql`
      select id, session_id, source, status, generation, created_at, last_activity_at, ended_at, end_reason,
             current_strategy, affinity_mode, current_model, current_phase, request_count, completed_count,
             auto_request_count, model_switches, forced_switches, error_count, fallback_count, tool_call_count,
             total_input_tokens, total_output_tokens, total_reasoning_tokens, total_latency_ms
      from routing_sessions
      where created_at >= ${since}::timestamptz and created_at < ${until}::timestamptz
        and (${f.status ?? null}::text is null or status = ${f.status ?? null})
        and (${f.model ?? null}::text is null or current_model = ${f.model ?? null})
        and (${f.affinity ?? null}::text is null or affinity_mode = ${f.affinity ?? null})
        and (${f.cursor ?? null}::bigint is null or id < ${f.cursor ?? null})
      order by id desc
      limit ${f.limit + 1}`;
    const hasMore = rows.length > f.limit;
    const page = rows.slice(0, f.limit).map((r) => ({ ...r, id: Number(r["id"]), ...bigints(r) }));
    return { object: "list", data: page, has_more: hasMore, next_cursor: hasMore ? String(page[page.length - 1]!.id) : null };
  }

  async get(sessionId: string) {
    const sql = this.handle.sql;
    const rows = await sql`select * from routing_sessions where session_id = ${sessionId} limit 1`;
    if (!rows.length) return null;
    const s = rowToState(rows[0] as Record<string, unknown>);
    const providers = [...new Set(s.modelHistory.map((m) => m.provider).filter((p): p is string => !!p))];
    const requests = await sql`
      select request_id, requested_model, resolved_model, provider_id, streaming, status, error_code, finish_reason,
             tool_call_count, client_disconnected, input_tokens, output_tokens, reasoning_tokens, latency_ms, ttft_ms,
             cost_status, estimated_cost_usd, created_at
      from inference_requests where session_id = ${sessionId} order by id desc limit 50`;
    return {
      object: "routing.session",
      id: Number(rows[0]!["id"]),
      ...s,
      provider_history: providers,
      recent_requests: requests.map((r) => ({ ...r, estimated_cost_usd: num(r["estimated_cost_usd"]) })),
    };
  }

  /**
   * The session's decisions in request order (session_request_number; decisions are written
   * asynchronously, so id order is not request order). Rows without a request number (the
   * session store was unavailable for that request) come last, by id. The cursor stays the
   * last row's id; the page continues after that row's (request number, id).
   */
  async decisions(sessionId: string, opts: { limit: number; cursor?: number | undefined }) {
    const sql = this.handle.sql;
    const cursor = opts.cursor ?? null;
    const rows = await sql`
      select id, decision_id, request_id, session_request_number, mode, strategy, requested_model, selected_model, selected_provider, executed_model,
             task_category, complexity, task_phase, task_phase_confidence, session_action, session_reason, session_context,
             confidence, est_latency_ms, quality_score, quality_source, cost_known, decision_latency_ms, fallback_occurred,
             fallback_chain, routing_error, inference_status, error_code, input_tokens, output_tokens, actual_cost_usd,
             cost_status, latency_ms, reasons, created_at
      from routing_decisions
      where session_id = ${sessionId}
        and (${cursor}::bigint is null or (coalesce(session_request_number, ${NO_NUMBER}), id) > (
          select coalesce(c.session_request_number, ${NO_NUMBER}), c.id from routing_decisions c where c.id = ${cursor}::bigint))
      order by coalesce(session_request_number, ${NO_NUMBER}), id
      limit ${opts.limit + 1}`;
    const hasMore = rows.length > opts.limit;
    const page = rows.slice(0, opts.limit).map((r) => ({ ...r, id: Number(r["id"]), actual_cost_usd: num(r["actual_cost_usd"]) }));
    return { object: "list", session_id: sessionId, data: page, has_more: hasMore, next_cursor: hasMore ? String(page[page.length - 1]!.id) : null };
  }
}

/** Sort key for decisions without a request number: after every numbered one. */
const NO_NUMBER = 2_147_483_647;

const round = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);
const bigints = (r: Record<string, unknown>) => ({
  total_input_tokens: Number(r["total_input_tokens"]),
  total_output_tokens: Number(r["total_output_tokens"]),
  total_reasoning_tokens: Number(r["total_reasoning_tokens"]),
  total_latency_ms: Number(r["total_latency_ms"]),
});
