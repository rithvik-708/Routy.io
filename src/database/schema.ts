import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * One row per inference request that passed authentication. Stores metadata only:
 * no prompts, no completions. `metadata` (jsonb) is the extension point for future
 * routing experiments (router version, candidate set, predicted scores, ...).
 */
export const inferenceRequests = pgTable(
  "inference_requests",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    requestId: text("request_id").notNull(),

    requestedModel: text("requested_model").notNull(),
    resolvedModel: text("resolved_model"),
    providerId: text("provider_id"),
    providerModelId: text("provider_model_id"),

    streaming: boolean("streaming").notNull(),
    status: text("status", { enum: ["success", "error"] }).notNull(),
    httpStatus: integer("http_status").notNull(),
    upstreamStatus: integer("upstream_status"),
    errorCode: text("error_code"),
    errorType: text("error_type"),
    finishReason: text("finish_reason"),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    /** An agent turn whose tool call came back as text, not as a structured call (R-54). */
    toolCallAsText: boolean("tool_call_as_text").notNull().default(false),
    clientDisconnected: boolean("client_disconnected").notNull().default(false),
    /** The request carried tool definitions (an agent turn). NULL on rows written before it was recorded. */
    requestHadTools: boolean("request_had_tools"),
    retries: integer("retries").notNull().default(0),

    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    totalTokens: integer("total_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    /** Of input_tokens (which include cache reads and writes), those read from the prompt cache. */
    cachedInputTokens: integer("cached_input_tokens"),
    /** Of input_tokens, those written to the prompt cache (Anthropic). */
    cacheWriteInputTokens: integer("cache_write_input_tokens"),
    /** "provider" = reported by upstream; "unavailable" = not reported (token columns null). */
    usageSource: text("usage_source", { enum: ["provider", "unavailable"] }).notNull(),

    latencyMs: integer("latency_ms").notNull(),
    timeToFirstTokenMs: integer("ttft_ms"),
    generationMs: integer("generation_ms"),
    /**
     * Streaming: the served attempt's own time to first token, from its upstream call (R-47).
     * ttft_ms is what the client waited, attempts that failed before a fallback included.
     * NULL on rows written before it was recorded.
     */
    attemptTtftMs: integer("attempt_ttft_ms"),

    /** Estimate from configured list prices, not the provider's billed amount. */
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 20, scale: 10, mode: "number" }),
    costStatus: text("cost_status", { enum: ["estimated", "estimated_without_cache_prices", "pricing_unknown", "usage_unavailable"] }).notNull(),
    pricingVersion: text("pricing_version"),
    pricingSnapshot: jsonb("pricing_snapshot"),

    metadata: jsonb("metadata").notNull().default(sql`'{}'::jsonb`),
    /** Phase 3: agent session id, when the request carried one. */
    sessionId: text("session_id"),
    /** The API the request used: chat_completions, responses or messages (R-37). */
    apiFormat: text("api_format", { enum: ["chat_completions", "responses", "messages"] }).notNull().default("chat_completions"),

    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  // Only the indexes queries use: every aggregate filters on created_at (stats, analytics),
  // sessions look rows up by session_id. Each extra index is write cost on the hottest table.
  (t) => [
    uniqueIndex("inference_requests_request_id_uq").on(t.requestId),
    index("inference_requests_session_idx").on(t.sessionId, t.id),
    index("inference_requests_created_at_idx").on(t.createdAt),
  ],
);

export type InferenceRequestRow = typeof inferenceRequests.$inferSelect;
export type NewInferenceRequestRow = typeof inferenceRequests.$inferInsert;

/**
 * One row per routing decision (intelligent and shadow modes). Joins to
 * inference_requests on request_id. Derived metadata only: features are counts
 * and booleans, candidates are per-model estimates and rejection reasons.
 */
export const routingDecisions = pgTable(
  "routing_decisions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    decisionId: text("decision_id").notNull(),
    requestId: text("request_id").notNull(),
    mode: text("mode", { enum: ["fixed", "intelligent", "shadow"] }).notNull(),
    strategy: text("strategy").notNull(),

    requestedModel: text("requested_model"),
    selectedModel: text("selected_model"),
    selectedProvider: text("selected_provider"),
    executedModel: text("executed_model"),

    taskCategory: text("task_category"),
    secondaryCategories: text("secondary_categories").array().notNull().default(sql`'{}'::text[]`),
    classificationConfidence: doublePrecision("classification_confidence"),
    complexity: text("complexity"),
    complexityScore: doublePrecision("complexity_score"),
    confidence: doublePrecision("confidence"),

    estimatedInputTokens: integer("est_input_tokens"),
    estimatedOutputTokens: integer("est_output_tokens"),
    /** Pre-inference estimate; NULL when pricing is unknown (cost_known = false). */
    estimatedCostUsd: numeric("est_cost_usd", { precision: 20, scale: 10, mode: "number" }),
    costKnown: boolean("cost_known"),
    estimatedLatencyMs: integer("est_latency_ms"),
    qualityScore: doublePrecision("quality_score"),
    qualitySource: text("quality_source"),

    predictedCorrectness: doublePrecision("predicted_correctness"),
    predictedOutputTokens: integer("predicted_output_tokens"),
    predictorVersion: text("predictor_version"),

    features: jsonb("features"),
    candidates: jsonb("candidates").notNull().default(sql`'[]'::jsonb`),
    reasons: jsonb("reasons").notNull().default(sql`'[]'::jsonb`),

    decisionLatencyMs: doublePrecision("decision_latency_ms"),
    fallbackOccurred: boolean("fallback_occurred").notNull().default(false),
    fallbackChain: jsonb("fallback_chain").notNull().default(sql`'[]'::jsonb`),
    routingError: text("routing_error"),

    shadowAgreement: boolean("shadow_agreement"),
    shadowCostDeltaUsd: numeric("shadow_cost_delta_usd", { precision: 20, scale: 10, mode: "number" }),
    /** "measured" (provider usage priced at both models) or "estimated" (pre-call estimates). */
    shadowCostDeltaSource: text("shadow_cost_delta_source"),
    shadowLatencyDeltaMs: integer("shadow_latency_delta_ms"),
    shadowQualityDelta: doublePrecision("shadow_quality_delta"),

    inferenceStatus: text("inference_status", { enum: ["success", "error", "not_executed"] }).notNull(),
    httpStatus: integer("http_status"),
    errorCode: text("error_code"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    actualCostUsd: numeric("actual_cost_usd", { precision: 20, scale: 10, mode: "number" }),
    costStatus: text("cost_status"),
    latencyMs: integer("latency_ms"),

    // Phase 3: session-aware routing (all nullable; null for request-level routing).
    sessionId: text("session_id"),
    sessionAction: text("session_action"),
    sessionReason: text("session_reason"),
    taskPhase: text("task_phase"),
    taskPhaseConfidence: doublePrecision("task_phase_confidence"),
    sessionContext: jsonb("session_context"),
    /**
     * The request's number within its session (1-based). Decisions are inserted
     * asynchronously, so id order is not request order; the session decisions endpoint
     * orders by this. NULL outside sessions and when the session store was unavailable.
     */
    sessionRequestNumber: integer("session_request_number"),
    /**
     * When the session (this incarnation of the id) was created. Request numbers restart at 1
     * when an id is reused after its session row was deleted, so the decisions endpoint
     * orders by (session_started_at, session_request_number, id). NULL outside sessions, and
     * in rows written before this column existed (those list first).
     */
    sessionStartedAt: timestamp("session_started_at", { withTimezone: true, mode: "date" }),
    /** The API the request used: chat_completions, responses or messages (R-37). */
    apiFormat: text("api_format", { enum: ["chat_completions", "responses", "messages"] }).notNull().default("chat_completions"),

    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("routing_decisions_decision_id_uq").on(t.decisionId),
    // Matches the decisions endpoint's order exactly, so a page is an index walk, not a sort.
    index("routing_decisions_session_order_idx").on(t.sessionId, t.sessionStartedAt.asc().nullsFirst(), t.sessionRequestNumber.asc().nullsLast(), t.id),
    index("routing_decisions_request_id_idx").on(t.requestId),
    index("routing_decisions_created_at_idx").on(t.createdAt),
    index("routing_decisions_mode_created_idx").on(t.mode, t.createdAt),
  ],
);

export type RoutingDecisionRow = typeof routingDecisions.$inferSelect;

/**
 * Phase 3: one row per agent session (identified by a client-supplied session id).
 * Aggregates and current routing state only. Per-request detail lives in
 * inference_requests / routing_decisions (joined on session_id); no prompt or
 * completion text is stored anywhere.
 */
export const routingSessions = pgTable(
  "routing_sessions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    sessionId: text("session_id").notNull(),
    source: text("source").notNull(),
    status: text("status", { enum: ["active", "expired", "terminated"] }).notNull(),
    generation: integer("generation").notNull().default(1),

    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true, mode: "date" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    endReason: text("end_reason"),

    initialRouting: jsonb("initial_routing"),
    currentStrategy: text("current_strategy"),
    affinityMode: text("affinity_mode"),
    currentModel: text("current_model"),
    currentProvider: text("current_provider"),
    currentModelSince: integer("current_model_since"),
    currentPhase: text("current_phase"),
    affinityState: jsonb("affinity_state").notNull().default(sql`'{}'::jsonb`),

    requestCount: integer("request_count").notNull().default(0),
    completedCount: integer("completed_count").notNull().default(0),
    autoRequestCount: integer("auto_request_count").notNull().default(0),
    modelSwitches: integer("model_switches").notNull().default(0),
    forcedSwitches: integer("forced_switches").notNull().default(0),
    errorCount: integer("error_count").notNull().default(0),
    fallbackCount: integer("fallback_count").notNull().default(0),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    totalInputTokens: bigint("total_input_tokens", { mode: "number" }).notNull().default(0),
    totalOutputTokens: bigint("total_output_tokens", { mode: "number" }).notNull().default(0),
    totalReasoningTokens: bigint("total_reasoning_tokens", { mode: "number" }).notNull().default(0),
    totalLatencyMs: bigint("total_latency_ms", { mode: "number" }).notNull().default(0),

    modelHistory: jsonb("model_history").notNull().default(sql`'[]'::jsonb`),
    recent: jsonb("recent").notNull().default(sql`'[]'::jsonb`),
    taskMetadata: jsonb("task_metadata"),
    version: integer("version").notNull().default(0),
  },
  // No index covers last_activity_at, which every save changes: when none of the indexed
  // columns change, a save is a HOT update (fillfactor 80 leaves room on the page; set in
  // the migration). expireIdle scans the active rows through the partial index on
  // expires_at; deleteEndedBefore uses the partial index on ended_at.
  (t) => [
    uniqueIndex("routing_sessions_session_id_uq").on(t.sessionId),
    index("routing_sessions_active_expires_idx").on(t.expiresAt).where(sql`status = 'active'`),
    index("routing_sessions_ended_idx").on(t.endedAt).where(sql`status <> 'active'`),
    index("routing_sessions_created_at_idx").on(t.createdAt),
    index("routing_sessions_current_model_idx").on(t.currentModel),
  ],
);

export type RoutingSessionRow = typeof routingSessions.$inferSelect;

/**
 * Live quality checks (#139): one row per judged sample. Scores and ids only, never content.
 */
export const qualityChecks = pgTable(
  "quality_checks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    requestId: text("request_id").notNull(),
    decisionId: text("decision_id"),
    modelId: text("model_id").notNull(),
    baselineModelId: text("baseline_model_id").notNull(),
    judgeModelId: text("judge_model_id").notNull(),
    category: text("category").notNull(),
    score: integer("score").notNull(),
    passed: boolean("passed").notNull(),
    rubricVersion: text("rubric_version").notNull(),
  },
  (t) => [index("quality_checks_created_at_idx").on(t.createdAt), index("quality_checks_model_category_idx").on(t.modelId, t.category)],
);
