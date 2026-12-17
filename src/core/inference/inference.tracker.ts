import type { ModelConfig } from "../models/model.types.js";
import { estimateCost } from "../../pricing/cost-calculator.js";
import type { TenantIds } from "../../observability/tenant-ids.js";
import type { RequestTelemetry, TelemetryService } from "../../observability/telemetry.service.js";
import { ProviderError, type RoutyError } from "../../utils/errors.js";
import { UNAVAILABLE_USAGE, type FinishReason, type MessageContent, type TokenUsage } from "./inference.types.js";
import { ContentScanner, isToolCallAsText } from "./text-tool-call.js";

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
  content: ContentScanner;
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
  /** The attempt's reply text (bounded), checked for a tool call written as text (R-54). */
  private content = new ContentScanner();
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
  /** Routy Cloud: the request's tenant, and its x-routy-tag (set by the API layer). */
  tenant: TenantIds | null = null;
  tag: string | null = null;
  /** Routy Cloud: false over the daily limit: the request is logged and counted, but no row is written. */
  analysed = true;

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
  /** Streaming: a content delta of the first choice. */
  noteContent(delta: string) {
    this.content.feed(delta);
  }
  /** Non-streaming: the first choice's reply content. */
  setContent(content: MessageContent | null | undefined) {
    this.content = new ContentScanner();
    if (typeof content === "string") this.content.feed(content);
    else if (content) for (const p of content) if (p.type === "text") this.content.feed(p.text);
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
  /** Estimated cost of attempts that were discarded (cut off, retried on another model). */
  private discardedCostUsd = 0;

  takeAttempt(): AttemptSnapshot {
    // A discarded attempt was still paid for: keep its cost for the daily spend cap (#141).
    const discarded = this.model ? estimateCost(this.usage, this.model.pricing).estimatedCostUsd : null;
    if (discarded !== null) this.discardedCostUsd += discarded;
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
      content: this.content,
    };
    this.content = new ContentScanner();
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
    this.content = snap.content;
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
      // R-54: an agent turn that returned its tool call as text, not as a structured call.
      toolCallAsText: status === "success" && !clientDisconnected && isToolCallAsText({ requestHadTools: this.requestHadTools, toolCallCount: this.toolCallCount, content: this.content.content }),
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
      ...(this.discardedCostUsd > 0 ? { discardedAttemptsCostUsd: Math.round(this.discardedCostUsd * 1e10) / 1e10 } : {}),
      costStatus: cost.status,
      pricingSnapshot: cost.pricingSnapshot,
      metadata:
        this.maxUpstreamGapMs === null
          ? this.metadata
          : { ...this.metadata, stream: { ...(this.metadata["stream"] as object | undefined), maxUpstreamGapMs: this.maxUpstreamGapMs } },
      sessionId: this.sessionId,
      ...(this.tenant ? { tenant: this.tenant, tag: this.tag } : {}),
      ...(this.analysed ? {} : { analysed: false }),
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
