import type { DatabaseHandle } from "../../database/client.js";
import type { SessionStore } from "./session-store.js";
import type { SessionState } from "./session.types.js";

type Row = Record<string, unknown>;

const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const toDateOrNull = (v: unknown): Date | null => (v === null || v === undefined ? null : toDate(v));
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export function rowToState(r: Row): SessionState {
  const aff = (r["affinity_state"] ?? {}) as Partial<SessionState["affinity"]>;
  return {
    sessionId: String(r["session_id"]),
    source: String(r["source"]) as SessionState["source"],
    status: String(r["status"]) as SessionState["status"],
    generation: num(r["generation"]),
    createdAt: toDate(r["created_at"]),
    lastActivityAt: toDate(r["last_activity_at"]),
    expiresAt: toDate(r["expires_at"]),
    endedAt: toDateOrNull(r["ended_at"]),
    endReason: (r["end_reason"] as string | null) ?? null,
    initialRouting: (r["initial_routing"] as SessionState["initialRouting"]) ?? null,
    currentStrategy: (r["current_strategy"] as string | null) ?? null,
    affinityMode: (r["affinity_mode"] as SessionState["affinityMode"]) ?? null,
    currentModel: (r["current_model"] as string | null) ?? null,
    currentProvider: (r["current_provider"] as string | null) ?? null,
    currentModelSince: r["current_model_since"] === null || r["current_model_since"] === undefined ? null : num(r["current_model_since"]),
    currentPhase: (r["current_phase"] as SessionState["currentPhase"]) ?? null,
    affinity: { anchorComplexity: aff.anchorComplexity ?? null, lastSwitchAt: aff.lastSwitchAt ?? null },
    requestCount: num(r["request_count"]),
    completedCount: num(r["completed_count"]),
    autoRequestCount: num(r["auto_request_count"]),
    modelSwitches: num(r["model_switches"]),
    forcedSwitches: num(r["forced_switches"]),
    errorCount: num(r["error_count"]),
    fallbackCount: num(r["fallback_count"]),
    toolCallCount: num(r["tool_call_count"]),
    totalInputTokens: num(r["total_input_tokens"]),
    totalOutputTokens: num(r["total_output_tokens"]),
    totalReasoningTokens: num(r["total_reasoning_tokens"]),
    totalLatencyMs: num(r["total_latency_ms"]),
    modelHistory: (r["model_history"] as SessionState["modelHistory"]) ?? [],
    recent: (r["recent"] as SessionState["recent"]) ?? [],
    taskMetadata: (r["task_metadata"] as SessionState["taskMetadata"]) ?? null,
    version: num(r["version"]),
  };
}

/**
 * PostgreSQL session store. Lookups use the unique index on session_id; saves are
 * single-statement upserts of the manager's snapshot (writes for one session are
 * serialized by the manager, so the latest snapshot always lands last).
 */
export class PostgresSessionStore implements SessionStore {
  readonly name = "postgres";
  constructor(private readonly handle: DatabaseHandle) {}

  async load(sessionId: string): Promise<SessionState | null> {
    const rows = await this.handle.sql`select * from routing_sessions where session_id = ${sessionId} limit 1`;
    return rows.length ? rowToState(rows[0] as Row) : null;
  }

  async save(s: SessionState): Promise<void> {
    const sql = this.handle.sql;
    // postgres-js v4: bind jsonb as a JSON string with an explicit cast.
    const j = (v: unknown) => JSON.stringify(v);
    // postgres-js v4: pass timestamps as ISO strings with explicit casts.
    await sql`
      insert into routing_sessions (
        session_id, source, status, generation, created_at, last_activity_at, expires_at, ended_at, end_reason,
        initial_routing, current_strategy, affinity_mode, current_model, current_provider, current_model_since,
        current_phase, affinity_state, request_count, completed_count, auto_request_count, model_switches,
        forced_switches, error_count, fallback_count, tool_call_count, total_input_tokens, total_output_tokens,
        total_reasoning_tokens, total_latency_ms, model_history, recent, task_metadata, version
      ) values (
        ${s.sessionId}, ${s.source}, ${s.status}, ${s.generation}, ${s.createdAt.toISOString()}::timestamptz,
        ${s.lastActivityAt.toISOString()}::timestamptz, ${s.expiresAt.toISOString()}::timestamptz,
        ${s.endedAt ? s.endedAt.toISOString() : null}::timestamptz, ${s.endReason},
        ${s.initialRouting ? j(s.initialRouting) : null}::jsonb, ${s.currentStrategy}, ${s.affinityMode}, ${s.currentModel},
        ${s.currentProvider}, ${s.currentModelSince}, ${s.currentPhase}, ${j(s.affinity)}::jsonb, ${s.requestCount},
        ${s.completedCount}, ${s.autoRequestCount}, ${s.modelSwitches}, ${s.forcedSwitches}, ${s.errorCount},
        ${s.fallbackCount}, ${s.toolCallCount}, ${s.totalInputTokens}, ${s.totalOutputTokens},
        ${s.totalReasoningTokens}, ${s.totalLatencyMs}, ${j(s.modelHistory)}::jsonb, ${j(s.recent)}::jsonb,
        ${s.taskMetadata ? j(s.taskMetadata) : null}::jsonb, ${s.version}
      )
      on conflict (session_id) do update set
        source = excluded.source, status = excluded.status, generation = excluded.generation,
        last_activity_at = excluded.last_activity_at, expires_at = excluded.expires_at,
        ended_at = excluded.ended_at, end_reason = excluded.end_reason,
        initial_routing = excluded.initial_routing, current_strategy = excluded.current_strategy,
        affinity_mode = excluded.affinity_mode, current_model = excluded.current_model,
        current_provider = excluded.current_provider, current_model_since = excluded.current_model_since,
        current_phase = excluded.current_phase, affinity_state = excluded.affinity_state,
        request_count = excluded.request_count, completed_count = excluded.completed_count,
        auto_request_count = excluded.auto_request_count, model_switches = excluded.model_switches,
        forced_switches = excluded.forced_switches, error_count = excluded.error_count,
        fallback_count = excluded.fallback_count, tool_call_count = excluded.tool_call_count,
        total_input_tokens = excluded.total_input_tokens, total_output_tokens = excluded.total_output_tokens,
        total_reasoning_tokens = excluded.total_reasoning_tokens, total_latency_ms = excluded.total_latency_ms,
        model_history = excluded.model_history, recent = excluded.recent, task_metadata = excluded.task_metadata,
        version = excluded.version
      -- Never let an older snapshot overwrite a newer one.
      where routing_sessions.version <= excluded.version`;
  }

  async expireIdle(idleBefore: Date, now: Date): Promise<number> {
    const rows = await this.handle.sql`
      update routing_sessions
      set status = 'expired', ended_at = ${now.toISOString()}::timestamptz,
          end_reason = case when expires_at <= ${now.toISOString()}::timestamptz then 'max_lifetime' else 'idle_timeout' end
      where status = 'active'
        and (last_activity_at < ${idleBefore.toISOString()}::timestamptz or expires_at <= ${now.toISOString()}::timestamptz)
      returning id`;
    return rows.length;
  }

  async deleteEndedBefore(endedBefore: Date): Promise<number> {
    const rows = await this.handle.sql`
      delete from routing_sessions
      where status <> 'active' and ended_at < ${endedBefore.toISOString()}::timestamptz
      returning id`;
    return rows.length;
  }
}
