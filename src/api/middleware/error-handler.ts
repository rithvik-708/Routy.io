import type { FastifyError, FastifyInstance } from "fastify";
import { DailySpendCapError } from "../../core/limits/spend-guard.js";
import {
  ProviderError,
  RetryAfterError,
  RoutyError,
  internalError,
  invalidRequest,
  notFoundRoute,
  toErrorEnvelope,
} from "../../utils/errors.js";
import { isAnthropicRoute, toAnthropicErrorEnvelope } from "../serializers/anthropic-errors.js";

/** The error body for this route: Anthropic's envelope on /v1/messages*, else Routy's OpenAI-style one. */
const envelopeFor = (url: string, err: RoutyError, requestId: string) =>
  isAnthropicRoute(url) ? toAnthropicErrorEnvelope(err, requestId) : toErrorEnvelope(err, requestId);

function fromFastifyError(err: FastifyError): RoutyError | null {
  if (err.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
    return new RoutyError({ status: 413, type: "invalid_request_error", code: "request_too_large", message: "Request body is too large." });
  }
  if (err.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
    return new RoutyError({
      status: 415,
      type: "invalid_request_error",
      code: "unsupported_media_type",
      message: "Content-Type must be application/json.",
    });
  }
  if (err.code === "FST_ERR_CTP_EMPTY_JSON_BODY" || err.code === "FST_ERR_CTP_INVALID_JSON_BODY" || err instanceof SyntaxError) {
    return invalidRequest("Request body is not valid JSON.", null, "invalid_json");
  }
  if (typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500) {
    return invalidRequest("Malformed request.");
  }
  return null;
}

/** Normalize every error into the Routy/OpenAI error envelope. */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError, request, reply) => {
    let routyErr: RoutyError;
    if (err instanceof RoutyError) routyErr = err;
    else routyErr = fromFastifyError(err) ?? internalError(err);

    if (routyErr.status >= 500 && !(err instanceof RoutyError && err.type !== "internal_error")) {
      request.log.error({ err }, "unhandled error");
    } else {
      request.log.info({ errorCode: routyErr.code, status: routyErr.status }, "request failed");
    }
    if (reply.sent || reply.raw.headersSent) return;
    // Pass the provider's back-off hint on, so OpenAI SDK clients wait as asked.
    if (routyErr instanceof ProviderError && routyErr.status === 429 && routyErr.retryAfterSeconds !== null) {
      void reply.header("retry-after", String(Math.max(0, Math.ceil(routyErr.retryAfterSeconds))));
    } else if (routyErr instanceof DailySpendCapError || routyErr instanceof RetryAfterError) {
      void reply.header("retry-after", String(routyErr.retryAfterSeconds));
    }
    void reply.status(routyErr.status).send(envelopeFor(request.url, routyErr, request.id));
  });

  app.setNotFoundHandler((request, reply) => {
    const err = notFoundRoute(request.method, request.url);
    void reply.status(404).send(envelopeFor(request.url, err, request.id));
  });
}
