import type { ModelConfig } from "../../models/model.types.js";
import { ProviderError, type ProviderErrorKind, type RateLimitScope } from "../../../utils/errors.js";

export interface FallbackStep {
  fromModel: string;
  toModel: string;
  errorCode: string;
  /**
   * A provider error kind, "length" for a reply discarded because it was cut off, or
   * "tool_call_as_text" for one that wrote its tool call as text (R-54).
   */
  errorKind: ProviderErrorKind | "length" | "tool_call_as_text";
  /** Provider-reported tokens of a discarded reply (spent, but not part of the served response). */
  discardedInputTokens?: number | null;
  discardedOutputTokens?: number | null;
  /**
   * How long the attempt took, from its start to its failure or rejection (R-47). A failed
   * attempt's wait belongs to the model that failed, not to the model that served the request.
   * Optional: absent on steps recorded before it existed.
   */
  latencyMs?: number;
  /** A 429 only: what it limited (the whole API key, or this model), and its Retry-After (R-48). */
  rateLimitScope?: RateLimitScope;
  retryAfterSeconds?: number;
  /**
   * A per-model 429 with Retry-After: until when (epoch ms) the model is held, counted from
   * when the attempt failed, not from when the request finished (the fallback may take
   * minutes, and the hold must not outlast the Retry-After by that long).
   */
  holdUntil?: number;
}

/** Why a successful attempt's result must not be served when another model can still try. */
export interface ResultRejection {
  errorCode: string;
  errorKind: "length" | "tool_call_as_text";
  discardedInputTokens?: number | null;
  discardedOutputTokens?: number | null;
}

/**
 * Provider failures where trying another model is safe: nothing has been sent to
 * the client yet and the failure says nothing about the request itself.
 * invalid_request (the provider rejected the request) and cancelled (the client
 * left) never fall back.
 */
const FALLBACK_KINDS: ReadonlySet<ProviderErrorKind> = new Set([
  "unavailable",
  "timeout",
  "rate_limit",
  "network",
  "model_not_found",
  "bad_response",
  "auth",
]);

export function isFallbackEligible(err: unknown, from: ModelConfig, to: ModelConfig): err is ProviderError {
  if (!(err instanceof ProviderError) || !FALLBACK_KINDS.has(err.kind)) return false;
  if (from.providerId !== to.providerId) return true;
  // Rejected credentials are per API key: they affect every model of that provider, so a
  // sibling model would fail the same way.
  if (err.kind === "auth") return false;
  // A 429 follows the provider's rateLimitScope: a key-wide limit holds every sibling model
  // too (trying one would only send more calls to a key that is already limited); a
  // per-model limit leaves the siblings callable (R-43).
  if (err.kind === "rate_limit") return err.rateLimitScope === "model";
  return true;
}

/**
 * Try `models` in order. `attempt` must only resolve once the response is safe to
 * commit (non-streaming: complete response; streaming: first upstream event
 * received, before any byte is written to the client). After that point no
 * fallback is possible, which is what guarantees no mid-stream provider switch
 * and no retry of a partially delivered stream.
 */
export async function executeWithFallback<T>(
  models: ModelConfig[],
  attempt: (model: ModelConfig, index: number) => Promise<T>,
  opts: {
    signal: AbortSignal;
    enabled: boolean;
    onFallback?: (step: FallbackStep) => void;
    /**
     * Routing replaced the model the client named, which is the last one here: any provider
     * failure goes back to it, also one isFallbackEligible excludes (the provider refusing the
     * request may be about the model that was never asked for).
     */
    anyFailure?: boolean;
    /**
     * Checks a completed result before it is committed. A rejection discards it and tries
     * the next model, when fallback is enabled, another model is left and the client is
     * still connected; otherwise the result is served as is. If every later attempt
     * fails, the last discarded result is served instead of the error. Only for results
     * that have not reached the client (non-streaming).
     */
    rejectResult?: (result: T, model: ModelConfig) => ResultRejection | null;
  },
): Promise<{ result: T; model: ModelConfig; chain: FallbackStep[] }> {
  const chain: FallbackStep[] = [];
  // The last result discarded by rejectResult: served after all if no later attempt succeeds,
  // so a usable (cut-off) reply is never traded for an error.
  let rejected: { result: T; model: ModelConfig } | null = null;
  for (let i = 0; ; i++) {
    const model = models[i]!;
    const startedAt = performance.now();
    const took = () => Math.round(performance.now() - startedAt);
    let result: T;
    try {
      result = await attempt(model, i);
    } catch (err) {
      const next = models[i + 1];
      if (!opts.enabled || !next || opts.signal.aborted || !(err instanceof ProviderError) || !(opts.anyFailure ? err.kind !== "cancelled" : isFallbackEligible(err, model, next))) {
        if (rejected && !opts.signal.aborted) return { ...rejected, chain };
        throw err;
      }
      const step: FallbackStep = {
        fromModel: model.id,
        toModel: next.id,
        errorCode: err.code,
        errorKind: err.kind,
        latencyMs: took(),
        ...(err.rateLimitScope ? { rateLimitScope: err.rateLimitScope } : {}),
        ...(err.retryAfterSeconds !== null ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
        ...(err.rateLimitScope === "model" && err.retryAfterSeconds ? { holdUntil: Date.now() + err.retryAfterSeconds * 1000 } : {}),
      };
      chain.push(step);
      opts.onFallback?.(step);
      continue;
    }
    const next = models[i + 1];
    const rejection = opts.enabled && next && !opts.signal.aborted ? (opts.rejectResult?.(result, model) ?? null) : null;
    if (!rejection || !next) return { result, model, chain };
    rejected = { result, model };
    const step: FallbackStep = { fromModel: model.id, toModel: next.id, ...rejection, latencyMs: took() };
    chain.push(step);
    opts.onFallback?.(step);
  }
}
