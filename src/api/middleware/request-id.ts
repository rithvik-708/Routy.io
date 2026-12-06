import type { IncomingMessage } from "node:http";
import { acceptOrCreateRequestId } from "../../utils/ids.js";

export const REQUEST_ID_HEADER = "x-request-id";

/**
 * Fastify `genReqId`: reuse a well-formed caller-supplied X-Request-Id (for
 * cross-service tracing), otherwise mint a new one.
 */
export function genRequestId(req: IncomingMessage): string {
  return acceptOrCreateRequestId(req.headers[REQUEST_ID_HEADER]);
}
