import type { FastifyInstance } from "fastify";
import type { SessionManager } from "../../core/sessions/session-manager.js";
import { invalidSession, SESSION_ID_PATTERN } from "../../core/sessions/session-id.js";
import { RoutyError } from "../../utils/errors.js";

const sessionNotFound = (id: string) =>
  new RoutyError({ status: 404, type: "invalid_request_error", code: "session_not_found", param: "sessionId", message: `Session '${id}' does not exist.` });

export const sessionsUnavailable = () =>
  new RoutyError({ status: 503, type: "service_unavailable_error", code: "sessions_unavailable", message: "The session subsystem is not available." });

/** Client-facing session lifecycle (normal API key). */
export function registerSessionLifecycleRoutes(app: FastifyInstance, deps: { sessions: SessionManager | null }): void {
  app.delete("/v1/routing/sessions/:sessionId", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    if (!SESSION_ID_PATTERN.test(sessionId)) throw invalidSession("session id must be 1-128 characters of A-Z a-z 0-9 . _ : -", "sessionId");
    if (!deps.sessions) throw sessionsUnavailable();
    let s;
    try {
      s = await deps.sessions.terminate(sessionId);
    } catch (err) {
      request.log.warn({ err, sessionId }, "session termination failed");
      throw sessionsUnavailable();
    }
    if (!s) throw sessionNotFound(sessionId);
    return { object: "routing.session", id: s.sessionId, status: s.status, ended_at: s.endedAt?.toISOString() ?? null, end_reason: s.endReason };
  });
}
