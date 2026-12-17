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
    ...(r["project_id"] ? { tenant: { projectId: String(r["project_id"]), environmentId: String(r["environment_id"]), apiKeyId: String(r["api_key_id"]) } } : {}),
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
    affinity: {
      anchorComplexity: aff.anchorComplexity ?? null,
      lastSwitchAt: aff.lastSwitchAt ?? null,
      taskCategory: aff.taskCategory ?? null,
      peakComplexity: aff.peakComplexity ?? null,
      compactedAt: aff.compactedAt ?? null,
    },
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

/** The session's JSONB columns, serialized as they are written. */
export type SessionJson = Record<"initial_routing" | "affinity_state" | "model_history" | "recent" | "task_metadata", string | null>;

export function sessionJson(s: SessionState): SessionJson {
  const j = (v: unknown) => JSON.stringify(v);
  return {
    initial_routing: s.initialRouting ? j(s.initialRouting) : null,
    affinity_state: j(s.affinity),
    model_history: j(s.modelHistory),
    recent: j(s.recent),
    task_metadata: s.taskMetadata ? j(s.taskMetadata) : null,
  };
}

/** Which JSONB columns differ from the last saved snapshot (all of them when there is none). */
export function changedJson(prev: SessionJson | undefined, next: SessionJson): Record<keyof SessionJson, boolean> {
  const ch = (k: keyof SessionJson) => !prev || prev[k] !== next[k];
  return {
    initial_routing: ch("initial_routing"),
    affinity_state: ch("affinity_state"),
    model_history: ch("model_history"),
    recent: ch("recent"),
    task_metadata: ch("task_metadata"),
  };
}

/** Sessions whose last saved JSONB is remembered at most (beyond it the oldest are forgotten: their next save is a full upsert). */
const MAX_REMEMBERED = 10_000;

/**
 * PostgreSQL session store. Lookups use the unique index on session_id. Writes for one
 * session are serialized by the manager, so the latest snapshot always lands last.
 *
 * Write cost: the first save of a session (in this process) is a full upsert. Only a
 * snapshot this process actually wrote is remembered: not one read by load() (jsonb comes
 * back with its keys reordered, so it would never compare equal), and not one the version
 * guard refused (the database does not hold it). Later saves
 * are an UPDATE that rewrites a JSONB column only when it changed since the last save
 * (model_history changes on a model switch, not every turn; affinity_state and
 * initial_routing rarely): an unchanged column keeps its stored value as is, so large
 * TOASTed values are not rewritten. Together with the index set (no index on
 * last_activity_at) and fillfactor 80, most saves are HOT updates.
 */
export class PostgresSessionStore implements SessionStore {
  readonly name = "postgres";
  private readonly saved = new Map<string, SessionJson>();
  constructor(private readonly handle: DatabaseHandle) {}

  async load(sessionId: string): Promise<SessionState | null> {
    const rows = await this.handle.sql`select * from routing_sessions where session_id = ${sessionId} limit 1`;
    if (!rows.length) return null;
    return rowToState(rows[0] as Row);
  }

  async save(s: SessionState): Promise<void> {
    const json = sessionJson(s);
    const prev = this.saved.get(s.sessionId);
    if (prev && (await this.update(s, json, changedJson(prev, json)))) {
      this.remember(s.sessionId, json);
      return;
    }
    if (await this.upsert(s, json)) this.remember(s.sessionId, json);
    // Refused: a newer version is stored. What it holds is unknown, so the next save is a full upsert.
    else this.saved.delete(s.sessionId);
  }

  private remember(id: string, json: SessionJson): void {
    this.saved.delete(id);
    this.saved.set(id, json);
    if (this.saved.size > MAX_REMEMBERED) this.saved.delete(this.saved.keys().next().value!);
  }

  /** In-place update of a row this process has seen. False when no row was updated (deleted, or a newer version is stored). */
  private async update(s: SessionState, json: SessionJson, ch: Record<keyof SessionJson, boolean>): Promise<boolean> {
    const sql = this.handle.sql;
    // postgres-js v4: jsonb as a JSON string with an explicit cast; timestamps as ISO strings.
    const r = await sql`
      update routing_sessions set
        source = ${s.source}, status = ${s.status}, generation = ${s.generation},
        last_activity_at = ${s.lastActivityAt.toISOString()}::timestamptz, expires_at = ${s.expiresAt.toISOString()}::timestamptz,
        ended_at = ${s.endedAt ? s.endedAt.toISOString() : null}::timestamptz, end_reason = ${s.endReason},
        current_strategy = ${s.currentStrategy}, affinity_mode = ${s.affinityMode}, current_model = ${s.currentModel},
        current_provider = ${s.currentProvider}, current_model_since = ${s.currentModelSince}, current_phase = ${s.currentPhase},
        request_count = ${s.requestCount}, completed_count = ${s.completedCount}, auto_request_count = ${s.autoRequestCount},
        model_switches = ${s.modelSwitches}, forced_switches = ${s.forcedSwitches}, error_count = ${s.errorCount},
        fallback_count = ${s.fallbackCount}, tool_call_count = ${s.toolCallCount},
        total_input_tokens = ${s.totalInputTokens}, total_output_tokens = ${s.totalOutputTokens},
        total_reasoning_tokens = ${s.totalReasoningTokens}, total_latency_ms = ${s.totalLatencyMs},
        initial_routing = case when ${ch.initial_routing} then ${ch.initial_routing ? json.initial_routing : null}::jsonb else initial_routing end,
        affinity_state = case when ${ch.affinity_state} then ${ch.affinity_state ? json.affinity_state : null}::jsonb else affinity_state end,
        model_history = case when ${ch.model_history} then ${ch.model_history ? json.model_history : null}::jsonb else model_history end,
        recent = case when ${ch.recent} then ${ch.recent ? json.recent : null}::jsonb else recent end,
        task_metadata = case when ${ch.task_metadata} then ${ch.task_metadata ? json.task_metadata : null}::jsonb else task_metadata end,
        version = ${s.version}
      where session_id = ${s.sessionId} and version <= ${s.version}`;
    return r.count > 0;
  }

  /** False when the version guard refused it (a newer snapshot is stored). */
  private async upsert(s: SessionState, json: SessionJson): Promise<boolean> {
    const sql = this.handle.sql;
    const r = await sql`
      insert into routing_sessions (
        session_id, source, status, generation, created_at, last_activity_at, expires_at, ended_at, end_reason,
        initial_routing, current_strategy, affinity_mode, current_model, current_provider, current_model_since,
        current_phase, affinity_state, request_count, completed_count, auto_request_count, model_switches,
        forced_switches, error_count, fallback_count, tool_call_count, total_input_tokens, total_output_tokens,
        total_reasoning_tokens, total_latency_ms, model_history, recent, task_metadata, version,
        project_id, environment_id, api_key_id
      ) values (
        ${s.sessionId}, ${s.source}, ${s.status}, ${s.generation}, ${s.createdAt.toISOString()}::timestamptz,
        ${s.lastActivityAt.toISOString()}::timestamptz, ${s.expiresAt.toISOString()}::timestamptz,
        ${s.endedAt ? s.endedAt.toISOString() : null}::timestamptz, ${s.endReason},
        ${json.initial_routing}::jsonb, ${s.currentStrategy}, ${s.affinityMode}, ${s.currentModel},
        ${s.currentProvider}, ${s.currentModelSince}, ${s.currentPhase}, ${json.affinity_state}::jsonb, ${s.requestCount},
        ${s.completedCount}, ${s.autoRequestCount}, ${s.modelSwitches}, ${s.forcedSwitches}, ${s.errorCount},
        ${s.fallbackCount}, ${s.toolCallCount}, ${s.totalInputTokens}, ${s.totalOutputTokens},
        ${s.totalReasoningTokens}, ${s.totalLatencyMs}, ${json.model_history}::jsonb, ${json.recent}::jsonb,
        ${json.task_metadata}::jsonb, ${s.version},
        ${s.tenant?.projectId ?? null}, ${s.tenant?.environmentId ?? null}, ${s.tenant?.apiKeyId ?? null}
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
    return r.count > 0;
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
