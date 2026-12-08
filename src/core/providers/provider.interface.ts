import type { NormalizedRequest, NormalizedResponse, NormalizedStreamEvent } from "../inference/inference.types.js";

export interface ProviderCallOptions {
  /**
   * Aborted when the downstream client disconnects (or the gateway shuts down).
   * Providers must stop upstream work promptly when it fires. Provider adapters own
   * their own timeouts and report them as ProviderError kind "timeout".
   */
  signal: AbortSignal;
  requestId: string;
  /**
   * Per-model overrides of the adapter's default timeout (milliseconds). Omitted
   * fields use the adapter's default. See ModelTimeouts for the semantics.
   */
  timeouts?: { firstByteMs?: number; idleMs?: number; totalMs?: number };
}

export type ProviderHealthStatus = "healthy" | "degraded" | "down" | "unknown";

export interface ProviderHealth {
  status: ProviderHealthStatus;
  checkedAt: string;
  latencyMs?: number;
  /** Client-safe detail (no secrets, no raw upstream bodies). */
  message?: string;
}

/**
 * Contract every upstream provider adapter implements. Adapters translate the
 * normalized request into the provider's wire format, and translate responses,
 * stream chunks, usage and errors back. Errors must be thrown as ProviderError.
 */
export interface LLMProvider {
  readonly id: string;
  /** Human-readable adapter kind, e.g. "openai-compatible". */
  readonly kind: string;

  generate(request: NormalizedRequest, options: ProviderCallOptions): Promise<NormalizedResponse>;

  /**
   * Stream a completion. The first yielded event is always `start` (emitted once the
   * upstream accepted the request); a single `usage` event, if usage is available,
   * is yielded after all deltas.
   */
  stream(request: NormalizedRequest, options: ProviderCallOptions): AsyncIterable<NormalizedStreamEvent>;

  healthCheck?(signal?: AbortSignal): Promise<ProviderHealth>;
}
