import { createHash, randomBytes, randomUUID } from "node:crypto";

/** Unique id for each inbound request; also returned in the x-request-id header. */
export const newRequestId = (): string => `req_${randomUUID().replace(/-/g, "")}`;

/** OpenAI-style completion id. */
export const newCompletionId = (): string => `chatcmpl-${randomBytes(12).toString("hex")}`;

/** Short, non-reversible fingerprint of a credential, safe to log. */
export const keyFingerprint = (key: string): string =>
  createHash("sha256").update(key).digest("hex").slice(0, 12);

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._\-]{8,128}$/;

/** Accept a caller-supplied request id only if it is well-formed; otherwise mint one. */
export function acceptOrCreateRequestId(incoming: unknown): string {
  return typeof incoming === "string" && REQUEST_ID_PATTERN.test(incoming) ? incoming : newRequestId();
}

/** Routing decision id (persisted in routing_decisions and referenced from inference_requests.metadata). */
export const newDecisionId = (): string => `rd_${randomUUID().replace(/-/g, "")}`;

/** Anthropic-style message id (POST /v1/messages). */
export const newAnthropicMessageId = (): string => `msg_${randomBytes(12).toString("hex")}`;

/** OpenAI Responses ids: the response, its output message and its function-call items. */
export const newResponseId = (): string => `resp_${randomBytes(12).toString("hex")}`;
export const newResponseItemId = (prefix: "msg" | "fc" | "rs"): string => `${prefix}_${randomBytes(12).toString("hex")}`;
