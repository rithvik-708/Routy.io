import type { CandidateEvaluation, RoutingMode } from "../core/routing/routing.types.js";
import type { RequestFeatures } from "../core/routing/features/feature.types.js";
import type { FallbackStep } from "../core/routing/reliability/routing-fallback.js";
import { pino } from "pino";
import type { DatabaseHandle } from "../database/client.js";
import { routingDecisions } from "../database/schema.js";
import { BatchWriter } from "./batch-writer.js";
import type { Logger } from "./logger.js";
import type { BatchSettings } from "./telemetry.service.js";
import { DropLogLimiter, tenantLog, tenantRow, type TenantIds } from "./tenant-ids.js";

/**
 * One routing decision plus the outcome of the request it was made for.
 * Derived metadata only: never prompts, code or responses.
 */
export interface RoutingTelemetryRecord {
  decisionId: string;
  requestId: string;
  mode: RoutingMode;
  strategy: string;
  requestedModel: string | null;
  selectedModel: string | null;
  selectedProvider: string | null;
  /** Model that actually served the request (differs on fallback, or in shadow mode). */
  executedModel: string | null;

  taskCategory: string | null;
  secondaryCategories: string[];
  classificationConfidence: number | null;
  complexity: string | null;
  complexityScore: number | null;
  confidence: number | null;

  estimatedInputTokens: number | null;
  estimatedOutputTokens: number | null;
  estimatedCostUsd: number | null;
  costKnown: boolean | null;
  estimatedLatencyMs: number | null;
  qualityScore: number | null;
  qualitySource: string | null;

  predictedCorrectness: number | null;
  predictedOutputTokens: number | null;
  predictorVersion: string | null;

  features: RequestFeatures | null;
  candidates: CandidateEvaluation[];
  reasons: string[];

  decisionLatencyMs: number | null;
  fallbackOccurred: boolean;
  fallbackChain: FallbackStep[];
  routingError: string | null;

  shadowAgreement: boolean | null;
  shadowCostDeltaUsd: number | null;
  /** "measured": real usage priced at both models; "estimated": pre-call estimates (chars/4). */
  shadowCostDeltaSource: "measured" | "estimated" | null;
  shadowLatencyDeltaMs: number | null;
  shadowQualityDelta: number | null;

  inferenceStatus: "success" | "error" | "not_executed";
  httpStatus: number | null;
  errorCode: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  actualCostUsd: number | null;
  costStatus: string | null;
  latencyMs: number | null;

  // Phase 3: session-aware routing (null for request-level routing).
  /** The API the request used (R-37). Optional: chat_completions when absent. */
  apiFormat?: "chat_completions" | "responses" | "messages";
  sessionId?: string | null;
  sessionAction?: string | null;
  sessionReason?: string | null;
  taskPhase?: string | null;
  taskPhaseConfidence?: number | null;
  sessionContext?: Record<string, unknown> | null;
  /** The request's number within its session (1-based): the order the decisions endpoint lists turns in. */
  sessionRequestNumber?: number | null;
  /** When the session was created: request numbers are only unique within one incarnation of an id. */
  sessionStartedAt?: Date | null;
  /** Routy Cloud: the request's tenant. Absent in selfhosted mode. */
  tenant?: TenantIds;

  createdAt: Date;
}

export interface RoutingTelemetrySink {
  readonly name: string;
  record(r: RoutingTelemetryRecord): Promise<void>;
  flush(): Promise<void>;
}

export class InMemoryRoutingTelemetrySink implements RoutingTelemetrySink {
  readonly name = "memory";
  readonly records: RoutingTelemetryRecord[] = [];
  async record(r: RoutingTelemetryRecord) {
    this.records.push(r);
  }
  async flush() {}
}

export class LogRoutingTelemetrySink implements RoutingTelemetrySink {
  readonly name = "log";
  constructor(private readonly logger: Logger) {}
  async record(r: RoutingTelemetryRecord) {
    this.logger.info({ routing: { ...r, candidates: r.candidates.length, features: undefined } }, "routing telemetry");
  }
  async flush() {}
}

/** routing_decisions rows, written in micro-batches (see BatchWriter). */
export class PostgresRoutingTelemetrySink implements RoutingTelemetrySink {
  readonly name = "postgres";
  private readonly writer: BatchWriter<typeof routingDecisions.$inferInsert>;

  constructor(
    private readonly handle: DatabaseHandle,
    opts: { logger?: Logger; batch?: BatchSettings } = {},
  ) {
    this.writer = new BatchWriter({
      name: "routing_decisions",
      projectOf: (row) => row.projectId ?? undefined,
      logger: opts.logger ?? pino({ level: "silent" }),
      ...opts.batch,
      write: async (rows) => {
        await this.handle.db.insert(routingDecisions).values(rows).onConflictDoNothing();
      },
    });
  }

  get dropped(): number {
    return this.writer.dropped;
  }

  async record(r: RoutingTelemetryRecord) {
    this.writer.add({
      decisionId: r.decisionId,
      requestId: r.requestId,
      mode: r.mode,
      strategy: r.strategy,
      requestedModel: r.requestedModel,
      selectedModel: r.selectedModel,
      selectedProvider: r.selectedProvider,
      executedModel: r.executedModel,
      taskCategory: r.taskCategory,
      secondaryCategories: r.secondaryCategories,
      classificationConfidence: r.classificationConfidence,
      complexity: r.complexity,
      complexityScore: r.complexityScore,
      confidence: r.confidence,
      estimatedInputTokens: r.estimatedInputTokens,
      estimatedOutputTokens: r.estimatedOutputTokens,
      estimatedCostUsd: r.estimatedCostUsd,
      costKnown: r.costKnown,
      estimatedLatencyMs: r.estimatedLatencyMs,
      qualityScore: r.qualityScore,
      qualitySource: r.qualitySource,
      predictedCorrectness: r.predictedCorrectness,
      predictedOutputTokens: r.predictedOutputTokens,
      predictorVersion: r.predictorVersion,
      features: r.features,
      candidates: r.candidates,
      reasons: r.reasons,
      decisionLatencyMs: r.decisionLatencyMs,
      fallbackOccurred: r.fallbackOccurred,
      fallbackChain: r.fallbackChain,
      routingError: r.routingError,
      shadowAgreement: r.shadowAgreement,
      shadowCostDeltaUsd: r.shadowCostDeltaUsd,
      shadowCostDeltaSource: r.shadowCostDeltaSource,
      shadowLatencyDeltaMs: r.shadowLatencyDeltaMs,
      shadowQualityDelta: r.shadowQualityDelta,
      inferenceStatus: r.inferenceStatus,
      httpStatus: r.httpStatus,
      errorCode: r.errorCode,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      actualCostUsd: r.actualCostUsd,
      costStatus: r.costStatus,
      latencyMs: r.latencyMs,
      sessionId: r.sessionId ?? null,
      sessionAction: r.sessionAction ?? null,
      sessionReason: r.sessionReason ?? null,
      taskPhase: r.taskPhase ?? null,
      taskPhaseConfidence: r.taskPhaseConfidence ?? null,
      sessionContext: r.sessionContext ?? null,
      sessionRequestNumber: r.sessionRequestNumber ?? null,
      sessionStartedAt: r.sessionStartedAt ?? null,
      apiFormat: r.apiFormat ?? "chat_completions",
      createdAt: r.createdAt,
      ...tenantRow(r.tenant),
    });
  }

  async flush() {
    await this.writer.flush();
  }
}

/** Non-blocking writer: failures are logged, never thrown to the request path. */
export class RoutingTelemetryService {
  private readonly pending = new Set<Promise<void>>();
  private droppedCount = 0;
  private readonly dropLog = new DropLogLimiter();

  constructor(
    private readonly sink: RoutingTelemetrySink,
    private readonly logger: Logger,
    /** Writes in flight at most; beyond it decisions are dropped (counted, logged). */
    private readonly maxPending = 5_000,
  ) {}

  get dropped(): number {
    return this.droppedCount;
  }

  get sinkName() {
    return this.sink.name;
  }

  /** Track an async write (e.g. waiting for a shadow decision) so flush() covers it. */
  track(work: Promise<RoutingTelemetryRecord | null>, tenant?: TenantIds): void {
    if (this.pending.size >= this.maxPending) {
      this.droppedCount++;
      work.catch(() => {});
      if (this.dropLog.due(tenant?.projectId)) {
        this.logger.warn({ ...tenantLog(tenant), sink: this.sink.name, pending: this.pending.size, droppedTotal: this.droppedCount }, "routing telemetry is not keeping up: decision dropped");
      }
      return;
    }
    const p = work
      .then((r) => (r ? this.write(r) : undefined))
      .catch((err: unknown) => this.logger.error({ err }, "failed to build routing telemetry"))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  private async write(r: RoutingTelemetryRecord): Promise<void> {
    this.logger.info(
      {
        requestId: r.requestId,
        decisionId: r.decisionId,
        ...tenantLog(r.tenant),
        mode: r.mode,
        strategy: r.strategy,
        selectedModel: r.selectedModel,
        executedModel: r.executedModel,
        taskCategory: r.taskCategory,
        complexity: r.complexity,
        decisionLatencyMs: r.decisionLatencyMs,
        fallbackOccurred: r.fallbackOccurred,
        routingError: r.routingError,
        ...(r.sessionId ? { sessionId: r.sessionId, sessionAction: r.sessionAction, taskPhase: r.taskPhase } : {}),
      },
      "routing decision",
    );
    try {
      await this.sink.record(r);
    } catch (err) {
      this.logger.error({ err, requestId: r.requestId, sink: this.sink.name }, "failed to persist routing decision");
    }
  }

  async flush(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
    await this.sink.flush();
  }
}
