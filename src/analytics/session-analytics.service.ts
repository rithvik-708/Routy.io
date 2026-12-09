import type { DatabaseHandle } from "../database/client.js";
import { rowToState } from "../core/sessions/session-store.postgres.js";
import { ANALYTICS_CACHE_TTL_MS, analyticsWindow, splitDistributions, TtlCache } from "./window.js";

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

const SESSION_DIST_COLUMNS = ["affinity_mode", "current_model", "source", "current_phase"] as const;

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/**
 * Session-level analytics over routing_sessions (aggregates), joined with
 * routing_decisions / inference_requests on session_id for per-request detail.
 * Read-only, raw SQL, structured telemetry only.
 */
export class SessionAnalyticsService {
  private readonly cache: TtlCache<unknown>;

  constructor(
    private readonly handle: DatabaseHandle,
    opts: { cacheTtlMs?: number } = {},
  ) {
    this.cache = new TtlCache(opts.cacheTtlMs ?? ANALYTICS_CACHE_TTL_MS);
  }

  /** Bounded window (see analyticsWindow); the summary is cached like routing analytics. */
  summary(f: SessionFilter) {
    const key = JSON.stringify(["sessions.summary", f.since?.toISOString() ?? null, f.until?.toISOString() ?? null]);
    return this.cache.get(key, () => this.computeSummary(f)) as ReturnType<SessionAnalyticsService["computeSummary"]>;
  }

  private async computeSummary(f: SessionFilter) {
    const sql = this.handle.sql;
    const { since, until } = analyticsWindow(f);
    const inWindow = sql`created_at >= ${since}::timestamptz and created_at < ${until}::timestamptz`;
    const [[a], distRows] = await Promise.all([
      sql`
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
      where ${inWindow}`,
      // Every distribution in one scan: one grouping set per column.
      sql`
      select affinity_mode, current_model, source, current_phase,
             grouping(affinity_mode)::int as g_affinity_mode, grouping(current_model)::int as g_current_model,
             grouping(source)::int as g_source, grouping(current_phase)::int as g_current_phase, count(*)::int as count
      from routing_sessions where ${inWindow}
      group by grouping sets ((affinity_mode), (current_model), (source), (current_phase))`,
    ]);
    const split = splitDistributions(distRows as Array<Record<string, unknown>>, SESSION_DIST_COLUMNS);
    const dist = (col: (typeof SESSION_DIST_COLUMNS)[number]) => {
      // NULL is reported as 'none' (and merged with a literal 'none', as before).
      const merged = new Map<string, number>();
      for (const d of split[col]) merged.set(d.key ?? "none", (merged.get(d.key ?? "none") ?? 0) + d.count);
      return [...merged].map(([key, count]) => ({ key, count })).sort((x, y) => y.count - x.count || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    };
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
      affinity: dist("affinity_mode"),
      current_models: dist("current_model"),
      sources: dist("source"),
      phases: dist("current_phase"),
      notes: [
        "Duration is last activity minus creation. Active sessions are still running.",
        "Token totals count provider-reported usage only; monetary cost is not aggregated here (pricing may be unknown).",
      ],
    };
  }

  async list(f: SessionListFilter) {
    const sql = this.handle.sql;
    const { since, until } = analyticsWindow(f);
    const rows = await sql`
      select id, session_id, source, status, generation, created_at, last_activity_at, ended_at, end_reason,
             current_strategy, affinity_mode, current_model, current_phase, request_count, completed_count,
             auto_request_count, model_switches, forced_switches, error_count, fallback_count, tool_call_count,
             total_input_tokens, total_output_tokens, total_reasoning_tokens, total_latency_ms
      from routing_sessions
      where created_at >= ${since}::timestamptz and created_at < ${until}::timestamptz
        ${f.status ? sql`and status = ${f.status}` : sql``}
        ${f.model ? sql`and current_model = ${f.model}` : sql``}
        ${f.affinity ? sql`and affinity_mode = ${f.affinity}` : sql``}
        ${f.cursor !== undefined ? sql`and id < ${f.cursor}` : sql``}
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
   * The session's decisions in request order: by session incarnation (session_started_at;
   * an id reused after its session row was deleted numbers its requests from 1 again), then
   * session_request_number (decisions are written asynchronously, so id order is not request
   * order), then id. Rows without a request number (the session store was unavailable for
   * that request) come last within their incarnation; rows from before session_started_at
   * existed come first. The order matches routing_decisions_session_order_idx, so a page is
   * an index walk. The cursor carries the last row's sort key itself, so a page still
   * continues correctly after that row has been deleted (retention).
   */
  async decisions(sessionId: string, opts: { limit: number; cursor?: string | undefined }) {
    const sql = this.handle.sql;
    const key = opts.cursor === undefined ? null : await this.decisionCursorKey(opts.cursor);
    const after = key === null ? sql`` : sql`and ${this.afterDecision(key)}`;
    const rows = await sql`
      select id, decision_id, request_id, session_request_number, session_started_at, mode, strategy, requested_model, selected_model, selected_provider, executed_model,
             task_category, complexity, task_phase, task_phase_confidence, session_action, session_reason, session_context,
             confidence, est_latency_ms, quality_score, quality_source, cost_known, decision_latency_ms, fallback_occurred,
             fallback_chain, routing_error, inference_status, error_code, input_tokens, output_tokens, actual_cost_usd,
             cost_status, latency_ms, reasons, created_at
      from routing_decisions
      where session_id = ${sessionId} ${after}
      order by session_started_at asc nulls first, session_request_number asc nulls last, id asc
      limit ${opts.limit + 1}`;
    const hasMore = rows.length > opts.limit;
    const page = rows.slice(0, opts.limit).map((r) => ({ ...r, id: Number(r["id"]), actual_cost_usd: num(r["actual_cost_usd"]) }));
    const last = rows[page.length - 1];
    return {
      object: "list",
      session_id: sessionId,
      data: page,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeDecisionCursor({ startedAt: toDate(last["session_started_at"]), number: (last["session_request_number"] as number | null) ?? null, id: Number(last["id"]) }) : null,
    };
  }

  /** The cursor's sort key; a plain id (cursors issued before the key was carried) is looked up. */
  private async decisionCursorKey(cursor: string): Promise<DecisionCursor | { legacyId: number }> {
    const key = decodeDecisionCursor(cursor);
    if (key) return key;
    const id = Number(cursor);
    const [row] = await this.handle.sql`select session_started_at, session_request_number from routing_decisions where id = ${id}`;
    // Deleted meanwhile: fall back to id order rather than ending the listing early.
    if (!row) return { legacyId: id };
    return { startedAt: toDate(row["session_started_at"]), number: (row["session_request_number"] as number | null) ?? null, id };
  }

  /** The predicate for rows after the cursor's position in the decisions order. */
  private afterDecision(key: DecisionCursor | { legacyId: number }) {
    const sql = this.handle.sql;
    if ("legacyId" in key) return sql`id > ${key.legacyId}`;
    const afterNumber =
      key.number === null
        ? sql`(session_request_number is null and id > ${key.id})`
        : sql`(session_request_number > ${key.number} or session_request_number is null or (session_request_number = ${key.number} and id > ${key.id}))`;
    if (key.startedAt === null) return sql`(session_started_at is not null or (session_started_at is null and ${afterNumber}))`;
    const t = key.startedAt.toISOString();
    return sql`(session_started_at > ${t}::timestamptz or (session_started_at = ${t}::timestamptz and ${afterNumber}))`;
  }
}

interface DecisionCursor {
  startedAt: Date | null;
  number: number | null;
  id: number;
}

const toDate = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

/** `<started-at ms or ->.<request number or ->.<id>`: opaque to clients. */
export function encodeDecisionCursor(c: DecisionCursor): string {
  return `${c.startedAt ? c.startedAt.getTime() : "-"}.${c.number ?? "-"}.${c.id}`;
}

export function decodeDecisionCursor(s: string): DecisionCursor | null {
  const m = /^(-|\d{1,15})\.(-|\d{1,10})\.(\d{1,18})$/.exec(s);
  if (!m) return null;
  return { startedAt: m[1] === "-" ? null : new Date(Number(m[1])), number: m[2] === "-" ? null : Number(m[2]), id: Number(m[3]) };
}


const round = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);
const bigints = (r: Record<string, unknown>) => ({
  total_input_tokens: Number(r["total_input_tokens"]),
  total_output_tokens: Number(r["total_output_tokens"]),
  total_reasoning_tokens: Number(r["total_reasoning_tokens"]),
  total_latency_ms: Number(r["total_latency_ms"]),
});
