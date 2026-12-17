/**
 * Unified error model. Every error that reaches a client is a RoutyError (or is
 * converted into a generic internal error) and serialized into the OpenAI-style
 * envelope: { error: { message, type, code, param, request_id } }.
 */

export type RoutyErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "rate_limit_error"
  | "upstream_error"
  | "service_unavailable_error"
  | "timeout_error"
  | "routing_error"
  | "internal_error";

export interface RoutyErrorOptions {
  status: number;
  type: RoutyErrorType;
  code: string;
  message: string;
  param?: string | null;
  cause?: unknown;
}

export class RoutyError extends Error {
  readonly status: number;
  readonly type: RoutyErrorType;
  readonly code: string;
  readonly param: string | null;

  constructor(opts: RoutyErrorOptions) {
    super(opts.message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "RoutyError";
    this.status = opts.status;
    this.type = opts.type;
    this.code = opts.code;
    this.param = opts.param ?? null;
  }
}

// ---- Client / gateway errors ------------------------------------------------

export const invalidApiKey = () =>
  new RoutyError({
    status: 401,
    type: "authentication_error",
    code: "invalid_api_key",
    message: "Invalid or missing API key. Send 'Authorization: Bearer <ROUTY_API_KEY>' (or 'x-api-key: <ROUTY_API_KEY>').",
  });

/** A RoutyError that tells the client when to retry (sent as `Retry-After`). */
export class RetryAfterError extends RoutyError {
  readonly retryAfterSeconds: number;
  constructor(opts: RoutyErrorOptions & { retryAfterSeconds: number }) {
    super(opts);
    this.name = "RetryAfterError";
    this.retryAfterSeconds = opts.retryAfterSeconds;
  }
}

// ---- Routy Cloud (contract C11.5: the messages are exact) ----

/** 401 for a missing, malformed, unknown or revoked Routy key, or a deleted project. */
export const invalidCloudApiKey = (appUrl: string) =>
  new RoutyError({
    status: 401,
    type: "authentication_error",
    code: "invalid_api_key",
    message: `Invalid Routy API key. Create one at ${appUrl}/projects`,
  });

/** 503: the key isn't cached and the control database can't be reached. */
export const keyVerificationUnavailable = () =>
  new RetryAfterError({
    status: 503,
    type: "service_unavailable_error",
    code: "service_unavailable",
    message: "Routy can't verify keys right now; retry shortly.",
    retryAfterSeconds: 5,
  });

/** 502: the saved provider key can't be decrypted (C6). */
export const providerCredentialUnreadable = (appUrl: string, provider: string, projectSlug: string) =>
  new RoutyError({
    status: 502,
    type: "upstream_error",
    code: "provider_credential_unreadable",
    message: `Routy couldn't read the saved ${provider} key. Re-add it at ${appUrl}/p/${projectSlug}/providers`,
  });

/** The cloud message for an upstream 401/403 on a tenant's saved key (code provider_authentication_failed). */
export const tenantProviderRejectedKeyMessage = (appUrl: string, provider: string, last4: string, projectSlug: string) =>
  `${provider} rejected the key saved in Routy (ending ${last4}). Update it at ${appUrl}/p/${projectSlug}/providers`;

/** 403: model "auto" on the Free plan (C8). */
export const planFeatureUnavailable = (appUrl: string) =>
  new RoutyError({
    status: 403,
    type: "permission_error",
    code: "plan_feature_unavailable",
    param: "model",
    message: `Model "auto" needs Routy Pro. Name a model, or upgrade at ${appUrl}/billing`,
  });

/** 400: model "auto" in an environment set to passthrough (C9). */
export const routingDisabled = (appUrl: string, projectSlug: string) =>
  new RoutyError({
    status: 400,
    type: "invalid_request_error",
    code: "routing_disabled",
    param: "model",
    message: `Routing is off in this environment (passthrough). Name a model, or change the mode at ${appUrl}/p/${projectSlug}/routing`,
  });

/** 400: the model resolves to a provider the project has no active key for (C11.6). */
export const providerNotConfigured = (appUrl: string, provider: string, projectSlug: string) =>
  new RoutyError({
    status: 400,
    type: "invalid_request_error",
    code: "provider_not_configured",
    param: "model",
    message: `This project has no ${provider} key. Add one at ${appUrl}/p/${projectSlug}/providers`,
  });

/** 400: no provider can be told apart for the requested model (C11.6). */
export const cloudModelNotFound = (appUrl: string, projectSlug: string, model: string) =>
  new RoutyError({
    status: 400,
    type: "invalid_request_error",
    code: "model_not_found",
    param: "model",
    message: `Routy can't tell which provider serves "${model}". Use "<provider>/${model}" (for example "deepinfra/${model}"), or add the provider at ${appUrl}/p/${projectSlug}/providers`,
  });

/** 429: over 10 times the project's daily limit (C10, C11.5). `n` is the project's count today. */
export const planLimitExceeded = (appUrl: string, n: number, limit: number, retryAfterSeconds: number) =>
  new RetryAfterError({
    status: 429,
    type: "rate_limit_error",
    code: "plan_limit_exceeded",
    message: `This project sent ${n} requests today, 10× its daily limit of ${limit}. Requests resume at 00:00 UTC (05:30 IST). Upgrade at ${appUrl}/billing`,
    retryAfterSeconds,
  });

/** 429: the environment's daily spend cap (C11.5). `$12.50`, or `$25` for a whole amount. */
export const cloudSpendCapReached = (appUrl: string, projectSlug: string, capUsd: number, retryAfterSeconds: number) =>
  new RetryAfterError({
    status: 429,
    type: "rate_limit_error",
    code: "daily_spend_cap_reached",
    message: `This environment reached its daily spend cap of $${Number.isInteger(capUsd) ? capUsd : capUsd.toFixed(2)} set in Routy. Raise it at ${appUrl}/p/${projectSlug}/routing, or wait until 00:00 UTC`,
    retryAfterSeconds,
  });

export const invalidRequest = (message: string, param?: string | null, code = "invalid_request") =>
  new RoutyError({ status: 400, type: "invalid_request_error", code, message, param: param ?? null });

export const unsupportedParameter = (param: string, detail?: string) =>
  new RoutyError({
    status: 400,
    type: "invalid_request_error",
    code: "unsupported_parameter",
    param,
    message: `Parameter '${param}' is not supported by Routy${detail ? `: ${detail}` : "."}`,
  });

export const modelNotFound = (model: string) =>
  new RoutyError({
    status: 404,
    type: "invalid_request_error",
    code: "model_not_found",
    param: "model",
    message: `The model '${model}' does not exist or is not available through Routy. See GET /v1/models.`,
  });

export const modelDisabled = (model: string) =>
  new RoutyError({
    status: 400,
    type: "invalid_request_error",
    code: "model_disabled",
    param: "model",
    message: `The model '${model}' is currently disabled.`,
  });

export const modelUnavailable = (model: string) =>
  new RoutyError({
    status: 503,
    type: "service_unavailable_error",
    code: "model_unavailable",
    param: "model",
    message: `The model '${model}' is configured but its provider is not available (missing credentials).`,
  });

export const capabilityNotSupported = (model: string, capability: string, param: string) =>
  new RoutyError({
    status: 400,
    type: "invalid_request_error",
    code: "capability_not_supported",
    param,
    message: `The model '${model}' does not support ${capability}.`,
  });

/** Routing could not find any model satisfying the request's hard requirements. */
export const noEligibleModel = (detail: string, unavailable: boolean) =>
  new RoutyError({
    status: unavailable ? 503 : 400,
    type: "routing_error",
    code: unavailable ? "no_available_model" : "no_eligible_model",
    param: "model",
    message: `Automatic routing found no ${unavailable ? "available" : "eligible"} model: ${detail}`,
  });

/** The requested routing strategy has no data to rank this request's eligible models (e.g. cheapest without prices). */
export const strategyUnavailable = (strategy: string, detail: string) =>
  new RoutyError({
    status: 400,
    type: "routing_error",
    code: "strategy_unavailable",
    param: "routing.strategy",
    message: `Routing strategy '${strategy}' cannot rank the eligible models: ${detail}`,
  });

export const invalidRoutingControl = (message: string, param = "routing") =>
  new RoutyError({ status: 400, type: "invalid_request_error", code: "invalid_routing_control", param, message });

export const analyticsUnavailable = () =>
  new RoutyError({
    status: 503,
    type: "service_unavailable_error",
    code: "analytics_unavailable",
    message: "Routing analytics require the PostgreSQL telemetry sink (TELEMETRY_SINK=postgres).",
  });

/** The gateway is shutting down: in-flight requests past the drain deadline end with this. */
export const serverShuttingDown = () =>
  new RoutyError({
    status: 503,
    type: "service_unavailable_error",
    code: "server_shutting_down",
    message: "Routy is shutting down and ended this request. Retry it.",
  });

export const notFoundRoute = (method: string, url: string) =>
  new RoutyError({
    status: 404,
    type: "invalid_request_error",
    code: "not_found",
    message: `Route ${method} ${url.split("?")[0]} not found.`,
  });

export const internalError = (cause?: unknown) =>
  new RoutyError({
    status: 500,
    type: "internal_error",
    code: "internal_error",
    message: "An internal error occurred. Retry later or contact the Routy operator with the request ID.",
    cause,
  });

// ---- Provider errors -------------------------------------------------------------

export type ProviderErrorKind =
  | "auth"
  | "rate_limit"
  | "timeout"
  | "unavailable"
  | "bad_response"
  | "network"
  | "invalid_request"
  | "model_not_found"
  | "cancelled";

const PROVIDER_ERROR_SHAPE: Record<
  ProviderErrorKind,
  { status: number; type: RoutyErrorType; code: string; retryable: boolean }
> = {
  // The gateway's own upstream credentials were rejected: not the client's fault.
  auth: { status: 502, type: "upstream_error", code: "provider_authentication_failed", retryable: false },
  rate_limit: { status: 429, type: "rate_limit_error", code: "provider_rate_limited", retryable: true },
  timeout: { status: 504, type: "timeout_error", code: "provider_timeout", retryable: false },
  unavailable: { status: 503, type: "service_unavailable_error", code: "provider_unavailable", retryable: true },
  bad_response: { status: 502, type: "upstream_error", code: "provider_bad_response", retryable: false },
  network: { status: 502, type: "upstream_error", code: "provider_network_error", retryable: true },
  invalid_request: { status: 400, type: "invalid_request_error", code: "provider_rejected_request", retryable: false },
  // Upstream does not know the configured providerModelId: a Routy configuration problem.
  model_not_found: { status: 502, type: "upstream_error", code: "provider_model_not_found", retryable: false },
  // Client went away; status 499 is only used for telemetry, nothing is sent.
  cancelled: { status: 499, type: "invalid_request_error", code: "client_disconnected", retryable: false },
};

const DEFAULT_PROVIDER_MESSAGES: Record<ProviderErrorKind, string> = {
  auth: "The upstream provider rejected Routy's credentials.",
  rate_limit: "The upstream provider is rate limiting requests. Retry later.",
  timeout: "The upstream provider did not respond in time.",
  unavailable: "The upstream provider is currently unavailable.",
  bad_response: "The upstream provider returned a malformed response.",
  network: "Routy could not reach the upstream provider.",
  invalid_request: "The upstream provider rejected the request.",
  model_not_found: "The upstream provider does not recognize the configured model.",
  cancelled: "The client disconnected before the request completed.",
};

/**
 * What an upstream 429 limits:
 * - "key": the provider's API key as a whole (every model behind it is limited);
 * - "model": one model behind the key (its siblings can still be called).
 */
export type RateLimitScope = "key" | "model";

export class ProviderError extends RoutyError {
  readonly kind: ProviderErrorKind;
  readonly providerId: string;
  /** HTTP status returned by the upstream provider, if a response was received. */
  readonly upstreamStatus: number | null;
  readonly retryable: boolean;
  /** Seconds the provider asked us to wait (Retry-After), if provided. */
  readonly retryAfterSeconds: number | null;
  /** rate_limit only: what the 429 limits ("key" when not stated). null for every other kind. */
  readonly rateLimitScope: RateLimitScope | null;

  constructor(opts: {
    kind: ProviderErrorKind;
    providerId: string;
    upstreamStatus?: number | null;
    /** Client-safe message. Must never contain secrets or raw upstream bodies. */
    message?: string;
    retryAfterSeconds?: number | null;
    /** rate_limit only. Default "key": a limit of unknown scope is assumed to cover every model of the provider. */
    rateLimitScope?: RateLimitScope;
    cause?: unknown;
  }) {
    const shape = PROVIDER_ERROR_SHAPE[opts.kind];
    super({
      status: shape.status,
      type: shape.type,
      code: shape.code,
      message: opts.message ?? DEFAULT_PROVIDER_MESSAGES[opts.kind],
      cause: opts.cause,
    });
    this.name = "ProviderError";
    this.kind = opts.kind;
    this.providerId = opts.providerId;
    this.upstreamStatus = opts.upstreamStatus ?? null;
    this.retryable = shape.retryable;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
    this.rateLimitScope = opts.kind === "rate_limit" ? (opts.rateLimitScope ?? "key") : null;
  }
}

// ---- Serialization ---------------------------------------------------------------

export interface ErrorEnvelope {
  error: {
    message: string;
    type: RoutyErrorType;
    code: string;
    param: string | null;
    request_id: string;
  };
}

export function toRoutyError(err: unknown): RoutyError {
  return err instanceof RoutyError ? err : internalError(err);
}

export function toErrorEnvelope(err: RoutyError, requestId: string): ErrorEnvelope {
  return {
    error: {
      message: err.message,
      type: err.type,
      code: err.code,
      param: err.param,
      request_id: requestId,
    },
  };
}

const SECRET_PATTERNS: RegExp[] = [
  /nvapi-[A-Za-z0-9_\-]{8,}/g,
  /sk-[A-Za-z0-9_\-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._\-]{8,}/gi,
  /(api[_-]?key["'=:\s]+)[A-Za-z0-9._\-]{8,}/gi,
];

/** Redact credential-looking substrings and bound the length of untrusted text. */
export function sanitizeUpstreamText(text: string, maxLength = 300): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) =>
      typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  out = out.replace(/\s+/g, " ").trim();
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}
