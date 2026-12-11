import type { ModelConfig } from "../models/model.types.js";
import { estimateCost } from "../../pricing/cost-calculator.js";
import type { RequestTelemetry, TelemetryService } from "../../observability/telemetry.service.js";
import { ProviderError, type RoutyError } from "../../utils/errors.js";
import { UNAVAILABLE_USAGE, type FinishReason, type TokenUsage } from "./inference.types.js";

/** Per-attempt tracker state, kept aside while another model is tried. */
export interface AttemptSnapshot {
  model: ModelConfig | null;
  upstreamStart: number | null;
  upstreamEnd: number | null;
  firstToken: number | null;
  upstreamStatus: number | null;
  usage: TokenUsage;
  finishReason: FinishReason | null;
  toolCallCount: number;
  maxUpstreamGapMs: number | null;
  /** How long the attempt ran: its upstream start to when it was taken (null if it never reached the upstream). */
  elapsedMs: number | null;
}

/**
 * Collects the lifecycle of one inference request and emits exactly one telemetry
 * record when it finishes. Timing uses a monotonic clock.
 */
export class InferenceTracker {
  readonly startedAt = new Date();
  private readonly t0 = performance.now();
  private upstreamStart: number | null = null;
  private upstreamEnd: number | null = null;
  private firstToken: number | null = null;
  private finished = false;
  private readonly finishListeners: Array<(t: RequestTelemetry) => void> = [];

  requestedModel = "";
  model: ModelConfig | null = null;
  streaming = false;
  retries = 0;
  upstreamStatus: number | null = null;
  usage: TokenUsage = { ...UNAVAILABLE_USAGE };
  finishReason: FinishReason | null = null;
  toolCallCount = 0;
  /** Set by the API layer once the request is parsed: it carried tool definitions. */
  requestHadTools = false;
  metadata: Record<string, unknown> = {};
  /** Phase 3: agent session id (set by the routing layer). */
  sessionId: string | null = null;
  /** The API the request used (set by the API layer, R-37). */
  apiFormat: "chat_completions" | "responses" | "messages" = "chat_completions";
  /**
   * Streaming: the longest wait for an upstream event after the first data event, time
   * spent waiting on a slow client excluded: the quantity a per-model idleMs limits (R-40).
   * Persisted as metadata.stream.maxUpstreamGapMs, so the limits can be set from its tail.
   */
  maxUpstreamGapMs: number | null = null;

  constructor(
    readonly requestId: string,
    private readonly telemetry: TelemetryService,
  ) {}

  markUpstreamStart() {
    this.upstreamStart ??= performance.now();
  }
  markUpstreamEnd() {
    this.upstreamEnd = performance.now();
  }
  markFirstToken() {
    this.firstToken ??= performance.now();
  }
  noteUpstreamGap(ms: number) {
    const v = Math.round(ms);
    if (this.maxUpstreamGapMs === null || v > this.maxUpstreamGapMs) this.maxUpstreamGapMs = v;
  }

  /**
   * Takes the per-attempt state (model, timing, usage, finish) of an attempt that failed or
   * whose result was discarded, and clears it so the next attempt is measured on its own:
   * its generation time and time to first token start at its own upstream call, not at the
   * failed attempt's (R-47). Pass the snapshot to restoreAttempt if that attempt's outcome
   * ends up being the request's (its error ends the request, or its discarded result is
   * served after all).
   */
  takeAttempt(): AttemptSnapshot {
    const snap: AttemptSnapshot = {
      elapsedMs: this.upstreamStart === null ? null : Math.round(performance.now() - this.upstreamStart),
      model: this.model,
      upstreamStart: this.upstreamStart,
      upstreamEnd: this.upstreamEnd,
      firstToken: this.firstToken,
      upstreamStatus: this.upstreamStatus,
      usage: this.usage,
      finishReason: this.finishReason,
      toolCallCount: this.toolCallCount,
      maxUpstreamGapMs: this.maxUpstreamGapMs,
    };
    this.maxUpstreamGapMs = null;
    this.upstreamStart = null;
    this.upstreamEnd = null;
    this.firstToken = null;
    this.upstreamStatus = null;
    this.usage = { ...UNAVAILABLE_USAGE };
    this.finishReason = null;
    this.toolCallCount = 0;
    return snap;
  }

  restoreAttempt(snap: AttemptSnapshot): void {
    this.model = snap.model;
    this.upstreamStart = snap.upstreamStart;
    this.upstreamEnd = snap.upstreamEnd;
    this.firstToken = snap.firstToken;
    this.upstreamStatus = snap.upstreamStatus;
    this.usage = snap.usage;
    this.finishReason = snap.finishReason;
    this.toolCallCount = snap.toolCallCount;
    this.maxUpstreamGapMs = snap.maxUpstreamGapMs;
  }

  /** Called once with the final telemetry record (routing telemetry, stats). Errors are contained. */
  onFinish(listener: (t: RequestTelemetry) => void): void {
    this.finishListeners.push(listener);
  }

  get isFinished() {
    return this.finished;
  }

  succeed(httpStatus = 200): void {
    this.finish("success", httpStatus, null, false);
  }

  fail(err: RoutyError, opts: { clientDisconnected?: boolean } = {}): void {
    if (err instanceof ProviderError && err.upstreamStatus !== null) this.upstreamStatus ??= err.upstreamStatus;
    this.finish("error", err.status, err, opts.clientDisconnected ?? false);
  }

  private finish(status: "success" | "error", httpStatus: number, err: RoutyError | null, clientDisconnected: boolean) {
    if (this.finished) return;
    this.finished = true;
    const now = performance.now();
    if (this.upstreamStart !== null && this.upstreamEnd === null) this.upstreamEnd = now;
    const cost = this.model ? estimateCost(this.usage, this.model.pricing) : estimateCost(this.usage, null);
    const record: RequestTelemetry = {
      requestId: this.requestId,
      requestedModel: this.requestedModel,
      resolvedModel: this.model?.id ?? null,
      providerId: this.model?.providerId ?? null,
      providerModelId: this.model?.providerModelId ?? null,
      streaming: this.streaming,
      status,
      httpStatus,
      upstreamStatus: this.upstreamStatus,
      errorCode: err?.code ?? null,
      errorType: err?.type ?? null,
      rateLimitScope: err instanceof ProviderError ? err.rateLimitScope : null,
      apiFormat: this.apiFormat,
      finishReason: this.finishReason,
      toolCallCount: this.toolCallCount,
      clientDisconnected,
      requestHadTools: this.requestHadTools,
      retries: this.retries,
      usage: this.usage,
      latencyMs: Math.round(now - this.t0),
      timeToFirstTokenMs: this.streaming && this.firstToken !== null ? Math.round(this.firstToken - this.t0) : null,
      attemptTtftMs:
        this.streaming && this.firstToken !== null && this.upstreamStart !== null ? Math.round(this.firstToken - this.upstreamStart) : null,
      generationMs:
        this.upstreamStart !== null && this.upstreamEnd !== null ? Math.round(this.upstreamEnd - this.upstreamStart) : null,
      estimatedCostUsd: cost.estimatedCostUsd,
      costStatus: cost.status,
      pricingSnapshot: cost.pricingSnapshot,
      metadata:
        this.maxUpstreamGapMs === null
          ? this.metadata
          : { ...this.metadata, stream: { ...(this.metadata["stream"] as object | undefined), maxUpstreamGapMs: this.maxUpstreamGapMs } },
      sessionId: this.sessionId,
      startedAt: this.startedAt,
      timestamp: new Date(),
    };
    this.telemetry.record(record);
    for (const listener of this.finishListeners) {
      try {
        listener(record);
      } catch {
        // Listeners are best-effort observers; they must never affect the request.
      }
    }
  }
}
