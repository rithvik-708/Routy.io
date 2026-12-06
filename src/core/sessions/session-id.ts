import { RoutyError } from "../../utils/errors.js";
import type { SessionRef } from "./session.types.js";

export const SESSION_HEADER = "x-routy-session-id";
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._:\-]{1,128}$/;

export const invalidSession = (message: string, param: string) =>
  new RoutyError({ status: 400, type: "invalid_request_error", code: "invalid_session", param, message });

type Headers = Record<string, string | string[] | undefined>;

function headerValue(headers: Headers, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Resolve the session id for a request. Order: routing.session_id, the
 * X-Routy-Session-ID header, then allowlisted client headers. An invalid explicit
 * id is a 400; an invalid client header is ignored (a client quirk must never fail
 * inference). Returns null when there is no session: request-level routing.
 */
export function resolveSessionRef(opts: {
  bodySessionId: string | undefined;
  headers: Headers;
  clientHeaders: readonly string[];
  onIgnored?: (header: string) => void;
}): SessionRef | null {
  if (opts.bodySessionId !== undefined) {
    if (!SESSION_ID_PATTERN.test(opts.bodySessionId)) {
      throw invalidSession("routing.session_id must be 1-128 characters of A-Z a-z 0-9 . _ : -", "routing.session_id");
    }
    return { id: opts.bodySessionId, source: "routy_body" };
  }
  const explicit = headerValue(opts.headers, SESSION_HEADER);
  if (explicit !== undefined) {
    if (!SESSION_ID_PATTERN.test(explicit)) {
      throw invalidSession("X-Routy-Session-ID must be 1-128 characters of A-Z a-z 0-9 . _ : -", "X-Routy-Session-ID");
    }
    return { id: explicit, source: "routy_header" };
  }
  for (const name of opts.clientHeaders) {
    const v = headerValue(opts.headers, name);
    if (v === undefined) continue;
    if (SESSION_ID_PATTERN.test(v)) return { id: v, source: `client_header:${name}` };
    opts.onIgnored?.(name);
  }
  return null;
}
