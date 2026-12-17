import type { IncomingMessage } from "node:http";
import { acceptOrCreateRequestId, newRequestId } from "../../utils/ids.js";

export const REQUEST_ID_HEADER = "x-request-id";

/**
 * Fastify `genReqId`: reuse a well-formed caller-supplied X-Request-Id (for
 * cross-service tracing), otherwise mint a new one.
 */
export function genRequestId(req: IncomingMessage): string {
  return acceptOrCreateRequestId(req.headers[REQUEST_ID_HEADER]);
}

/**
 * Routy Cloud: always minted here (contract C11.4). Request ids are unique across tenants in
 * telemetry, so a client-sent X-Request-Id is ignored: one tenant can never collide with
 * another's rows.
 */
export const genCloudRequestId = (): string => newRequestId();
