import type { FinishReason } from "./inference.types.js";

/** The fields of a finished (or candidate) reply that decide whether it was cut off. */
export interface CutOffInput {
  status: "success" | "error";
  finishReason: FinishReason | null;
  toolCallCount: number;
  clientDisconnected: boolean;
  /** The request carried tool definitions (an agent turn). */
  requestHadTools: boolean;
}

/**
 * The single definition of a cut-off reply, shared by session routing, routing
 * statistics and the pre-response truncation fallback:
 *
 *   an agent turn (the request carried tools) that succeeded, stopped at the token
 *   limit (finish_reason=length) and returned no tool calls, while the client was
 *   still connected.
 *
 * Only agent turns count. A side request with a deliberately small max_tokens (for
 * example a client's title generation) that stops at the limit did what it was asked
 * and says nothing about the model.
 */
export function isCutOffReply(r: CutOffInput): boolean {
  return r.requestHadTools && r.status === "success" && r.finishReason === "length" && r.toolCallCount === 0 && !r.clientDisconnected;
}

/** Fallback / session reason code for a reply discarded or abandoned because it was cut off. */
export const LENGTH_TRUNCATION_CODE = "length_truncation";
