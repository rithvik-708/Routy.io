import type { RequestTelemetry } from "../../observability/telemetry.service.js";
import { PROVIDER_FAILURE_CODES } from "../routing/stats/routing-stats.js";

/**
 * A streaming request that failed for a provider reason (stall, network error,
 * upstream error) after output had already reached the client. Routy cannot switch
 * models at that point without duplicating or corrupting the response, so recovery
 * happens on the client's retry: session routing moves to another model.
 *
 * Failures before any output are not mid-stream: they get a proper HTTP status and,
 * for automatic routing, a pre-response fallback.
 */
export function isMidStreamFailure(t: Pick<RequestTelemetry, "streaming" | "status" | "errorCode" | "clientDisconnected" | "metadata">): boolean {
  if (!t.streaming || t.status !== "error" || t.clientDisconnected || t.errorCode === null) return false;
  if (!PROVIDER_FAILURE_CODES.has(t.errorCode)) return false;
  return (t.metadata["stream"] as { outputStarted?: boolean } | undefined)?.outputStarted === true;
}
