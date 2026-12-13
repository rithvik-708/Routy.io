import type { RoutyError } from "../../utils/errors.js";

/**
 * Anthropic error types by HTTP status (https://docs.anthropic.com/en/api/errors). Routy's own
 * code is kept alongside as `routy_code`, so a client can still tell e.g. no_eligible_model
 * from a provider failure.
 */
function anthropicErrorType(err: RoutyError): string {
  if (err.status === 400 || err.status === 415 || err.status === 422) return "invalid_request_error";
  if (err.status === 401) return "authentication_error";
  if (err.status === 403) return "permission_error";
  if (err.status === 404) return "not_found_error";
  if (err.status === 413) return "request_too_large";
  if (err.status === 429) return "rate_limit_error";
  if (err.status === 503 || err.status === 529) return "overloaded_error";
  return "api_error";
}

/** The Anthropic error envelope: {"type":"error","error":{"type":...,"message":...}}. */
export function toAnthropicErrorEnvelope(err: RoutyError, requestId: string) {
  return {
    type: "error" as const,
    error: { type: anthropicErrorType(err), message: err.message, routy_code: err.code, ...(err.param ? { param: err.param } : {}) },
    request_id: requestId,
  };
}

/** Routes answered in the Anthropic envelope (every error, including authentication and 404s). */
export const isAnthropicRoute = (url: string): boolean => url === "/v1/messages" || url.startsWith("/v1/messages/") || url.startsWith("/v1/messages?");
