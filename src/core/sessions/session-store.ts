import type { SessionState } from "./session.types.js";

/**
 * Persistence for session state. The SessionManager owns the live state in
 * memory and saves full snapshots through a per-session serialized queue, so a
 * store only needs load / save (upsert) plus housekeeping.
 */
export interface SessionStore {
  readonly name: string;
  load(sessionId: string): Promise<SessionState | null>;
  save(state: SessionState): Promise<void>;
  /** Mark active sessions idle since before `idleBefore` (or past expires_at) as expired. Returns the count. */
  expireIdle(idleBefore: Date, now: Date): Promise<number>;
  /** Delete non-active sessions that ended before `endedBefore`. Returns the count. */
  deleteEndedBefore(endedBefore: Date): Promise<number>;
}

export function cloneState(s: SessionState): SessionState {
  return structuredClone(s);
}

/** Process-local store (TELEMETRY_SINK=log, tests). Holds deep copies so callers cannot alias it. */
export class InMemorySessionStore implements SessionStore {
  readonly name: string = "memory";
  readonly rows = new Map<string, SessionState>();

  async load(sessionId: string): Promise<SessionState | null> {
    const s = this.rows.get(sessionId);
    return s ? cloneState(s) : null;
  }

  async save(state: SessionState): Promise<void> {
    this.rows.set(state.sessionId, cloneState(state));
  }

  async expireIdle(idleBefore: Date, now: Date): Promise<number> {
    let n = 0;
    for (const s of this.rows.values()) {
      if (s.status === "active" && (s.lastActivityAt < idleBefore || s.expiresAt <= now)) {
        s.status = "expired";
        s.endedAt = now;
        s.endReason = s.expiresAt <= now ? "max_lifetime" : "idle_timeout";
        n++;
      }
    }
    return n;
  }

  async deleteEndedBefore(endedBefore: Date): Promise<number> {
    let n = 0;
    for (const [id, s] of this.rows) {
      if (s.status !== "active" && s.endedAt && s.endedAt < endedBefore) {
        this.rows.delete(id);
        n++;
      }
    }
    return n;
  }
}
