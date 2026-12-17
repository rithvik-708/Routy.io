import type { FinishReason, TokenUsage } from "../core/inference/inference.types.js";
import type { ModelPricing } from "../core/models/model.types.js";
import { pino } from "pino";
import type { DatabaseHandle } from "../database/client.js";
import { inferenceRequests, type NewInferenceRequestRow } from "../database/schema.js";
import type { CostStatus } from "../pricing/cost-calculator.js";
import type { RateLimitScope } from "../utils/errors.js";
import { BatchWriter, type BatchWriterOptions } from "./batch-writer.js";
import type { Logger } from "./logger.js";
import { DropLogLimiter, tenantLog, tenantRow, type TenantIds } from "./tenant-ids.js";

export interface RequestTelemetry {
  requestId: string;

  requestedModel: string;
  resolvedModel: string | null;
  providerId: string | null;
  providerModelId: string | null;

  streaming: boolean;
  status: "success" | "error";
  httpStatus: number;
  upstreamStatus: number | null;
  errorCode: string | null;
  errorType: string | null;
  /**
   * A 429 only: what it limited (see RateLimitScope). In memory only, for session routing;
   * not persisted. Optional: absent on records built before it existed.
   */
  rateLimitScope?: RateLimitScope | null;
  /** The API the request used (R-37). Optional: absent on records built before it existed (chat_completions). */
  apiFormat?: "chat_completions" | "responses" | "messages";
  finishReason: FinishReason | null;
  toolCallCount: number;
  /**
   * An agent turn that returned no structured tool call but tool-call markup in its text (R-54):
   * the client takes the markup as the final answer. Optional: absent on records built before.
   */
  toolCallAsText?: boolean;
  clientDisconnected: boolean;
  /** The request carried tool definitions (an agent turn). Used to tell cut-off replies from short side requests. */
  requestHadTools: boolean;
  retries: number;

  usage: TokenUsage;

  /**
   * Request start to completion (last byte for streams): what the client waited, attempts
   * that failed before a fallback included.
   */
  latencyMs: number;
  /** Streaming only: request start to first content/tool-call delta sent (client-visible). */
  timeToFirstTokenMs: number | null;
  /**
   * Streaming only: the served attempt's upstream call start to its first content, reasoning
   * or tool-call delta. Unlike timeToFirstTokenMs, it excludes attempts that failed before it
   * (R-47): it is the model's own time to first token. Optional: absent on records built
   * before it existed.
   */
  attemptTtftMs?: number | null;
  /**
   * The served (or last) attempt's upstream call start to its last upstream byte: the model's
   * own turn time. Attempts that failed before a fallback are not included (R-47).
   */
  generationMs: number | null;

  estimatedCostUsd: number | null;
  costStatus: CostStatus;
  /** Estimated cost of attempts discarded before the served one (not persisted; counted by the spend cap). */
  discardedAttemptsCostUsd?: number;
  pricingSnapshot: ModelPricing | null;

  metadata: Record<string, unknown>;
  /** Phase 3: agent session id, when the request carried one. */
  sessionId?: string | null;
  /** Routy Cloud: the tenant and the request's x-routy-tag. Absent in selfhosted mode. */
  tenant?: TenantIds;
  tag?: string | null;
  /** False: over the project's daily limit, so no row is written (contract C10). Absent = analysed. */
  analysed?: false;

  startedAt: Date;
  timestamp: Date;
}

export interface TelemetrySink {
  readonly name: string;
  record(t: RequestTelemetry): Promise<void>;
  /** Wait for in-flight writes (graceful shutdown, tests). */
  flush(): Promise<void>;
  /** true/false for sinks with a backing store, null when not applicable. */
  healthy(): Promise<boolean | null>;
}

/** Keeps records in memory. Used by tests. */
export class InMemoryTelemetrySink implements TelemetrySink {
  readonly name = "memory";
  readonly records: RequestTelemetry[] = [];
  async record(t: RequestTelemetry) {
    this.records.push(t);
  }
  async flush() {}
  async healthy() {
    return null;
  }
}

/** Writes telemetry only to the structured log (TELEMETRY_SINK=log). */
export class LogTelemetrySink implements TelemetrySink {
  readonly name = "log";
  constructor(private readonly logger: Logger) {}
  async record(t: RequestTelemetry) {
    this.logger.info({ telemetry: t }, "inference telemetry");
  }
  async flush() {}
  async healthy() {
    return null;
  }
}

export type BatchSettings = Pick<BatchWriterOptions<unknown>, "maxBatch" | "flushIntervalMs" | "maxBuffered" | "maxAttempts">;

/**
 * inference_requests rows, written in micro-batches (one multi-row INSERT per batch, see
 * BatchWriter). record() only enqueues; flush() writes what is buffered.
 */
export class PostgresTelemetrySink implements TelemetrySink {
  readonly name = "postgres";
  private readonly writer: BatchWriter<NewInferenceRequestRow>;

  constructor(
    private readonly handle: DatabaseHandle,
    opts: { logger?: Logger; batch?: BatchSettings } = {},
  ) {
    this.writer = new BatchWriter({
      name: "inference_requests",
      projectOf: (row) => row.projectId ?? undefined,
      logger: opts.logger ?? pino({ level: "silent" }),
      ...opts.batch,
      write: async (rows) => {
        // request_id is unique: a batch retried after an ambiguous failure must not fail on rows that landed.
        await this.handle.db.insert(inferenceRequests).values(rows).onConflictDoNothing();
      },
    });
  }

  /** Rows dropped because the database could not keep up (bounded buffer) or kept failing. */
  get dropped(): number {
    return this.writer.dropped;
  }

  async record(t: RequestTelemetry) {
    this.writer.add({
      requestId: t.requestId,
      requestedModel: t.requestedModel,
      resolvedModel: t.resolvedModel,
      providerId: t.providerId,
      providerModelId: t.providerModelId,
      streaming: t.streaming,
      status: t.status,
      httpStatus: t.httpStatus,
      upstreamStatus: t.upstreamStatus,
      errorCode: t.errorCode,
      errorType: t.errorType,
      finishReason: t.finishReason,
      toolCallCount: t.toolCallCount,
      toolCallAsText: t.toolCallAsText ?? false,
      clientDisconnected: t.clientDisconnected,
      requestHadTools: t.requestHadTools,
      retries: t.retries,
      inputTokens: t.usage.inputTokens,
      outputTokens: t.usage.outputTokens,
      totalTokens: t.usage.totalTokens,
      reasoningTokens: t.usage.reasoningTokens ?? null,
      cachedInputTokens: t.usage.cachedInputTokens ?? null,
      cacheWriteInputTokens: t.usage.cacheWriteInputTokens ?? null,
      usageSource: t.usage.source,
      latencyMs: t.latencyMs,
      timeToFirstTokenMs: t.timeToFirstTokenMs,
      generationMs: t.generationMs,
      attemptTtftMs: t.attemptTtftMs ?? null,
      estimatedCostUsd: t.estimatedCostUsd,
      costStatus: t.costStatus,
      pricingVersion: t.pricingSnapshot?.version ?? null,
      pricingSnapshot: t.pricingSnapshot,
      metadata: t.metadata,
      sessionId: t.sessionId ?? null,
      apiFormat: t.apiFormat ?? "chat_completions",
      startedAt: t.startedAt,
      createdAt: t.timestamp,
      ...tenantRow(t.tenant),
      tag: t.tag ?? null,
    });
  }

  async flush() {
    await this.writer.flush();
  }

  async healthy() {
    return this.handle.ping();
  }
}

/**
 * Records telemetry off the response path. Failures are logged (never thrown to
 * the client, never silently dropped).
 */
export class TelemetryService {
  private readonly pending = new Set<Promise<void>>();
  private droppedCount = 0;
  private readonly dropLog = new DropLogLimiter();

  constructor(
    private readonly sink: TelemetrySink,
    private readonly logger: Logger,
    /** Sink writes in flight at most; beyond it records are dropped (counted, logged) instead of piling up in memory. */
    private readonly maxPending = 5_000,
  ) {}

  /** Records dropped because the sink could not keep up. */
  get dropped(): number {
    return this.droppedCount;
  }

  get sinkName() {
    return this.sink.name;
  }

  private readonly observers: Array<(t: RequestTelemetry) => void> = [];

  /** Called with every finished request (e.g. the daily spend cap). Observers must not throw. */
  addObserver(fn: (t: RequestTelemetry) => void): void {
    this.observers.push(fn);
  }

  record(t: RequestTelemetry): void {
    for (const fn of this.observers) {
      try {
        fn(t);
      } catch {
        // An observer never affects the request or the telemetry write.
      }
    }
    this.logger.info(
      {
        requestId: t.requestId,
        ...tenantLog(t.tenant),
        requestedModel: t.requestedModel,
        resolvedModel: t.resolvedModel,
        providerId: t.providerId,
        streaming: t.streaming,
        status: t.status,
        httpStatus: t.httpStatus,
        errorCode: t.errorCode,
        ...(t.toolCallAsText ? { toolCallAsText: true } : {}),
        latencyMs: t.latencyMs,
        ttftMs: t.timeToFirstTokenMs,
        generationMs: t.generationMs,
        inputTokens: t.usage.inputTokens,
        outputTokens: t.usage.outputTokens,
        usageSource: t.usage.source,
        estimatedCostUsd: t.estimatedCostUsd,
        retries: t.retries,
        clientDisconnected: t.clientDisconnected,
        ...(t.sessionId ? { sessionId: t.sessionId } : {}),
        ...(t.analysed === false ? { analysed: false } : {}),
      },
      "inference completed",
    );
    if (t.analysed === false) return;
    if (this.pending.size >= this.maxPending) {
      this.droppedCount++;
      // At most one warning per 10 s (per project): a dropping sink must not also flood the log.
      if (this.dropLog.due(t.tenant?.projectId)) {
        this.logger.warn({ ...tenantLog(t.tenant), sink: this.sink.name, pending: this.pending.size, droppedTotal: this.droppedCount }, "telemetry sink is not keeping up: record dropped");
      }
      return;
    }
    const p = this.sink
      .record(t)
      .catch((err: unknown) => {
        this.logger.error({ err, requestId: t.requestId, sink: this.sink.name }, "failed to persist telemetry");
      })
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
    await this.sink.flush();
  }

  /** The sink's health, answered within `timeoutMs` (a stuck database counts as unhealthy). */
  async healthy(timeoutMs = 1_000): Promise<boolean | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
    try {
      return await Promise.race([this.sink.healthy().catch(() => false), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
