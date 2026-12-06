import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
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
    clientDisconnected: boolean("client_disconnected").notNull().default(false),
    retries: integer("retries").notNull().default(0),

    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    totalTokens: integer("total_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    cachedInputTokens: integer("cached_input_tokens"),
    /** "provider" = reported by upstream; "unavailable" = not reported (token columns null). */
    usageSource: text("usage_source", { enum: ["provider", "unavailable"] }).notNull(),

    latencyMs: integer("latency_ms").notNull(),
    timeToFirstTokenMs: integer("ttft_ms"),
    generationMs: integer("generation_ms"),

    /** Estimate from configured list prices, not the provider's billed amount. */
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 20, scale: 10, mode: "number" }),
    costStatus: text("cost_status", { enum: ["estimated", "pricing_unknown", "usage_unavailable"] }).notNull(),
    pricingVersion: text("pricing_version"),
    pricingSnapshot: jsonb("pricing_snapshot"),

    metadata: jsonb("metadata").notNull().default(sql`'{}'::jsonb`),

    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("inference_requests_request_id_uq").on(t.requestId),
    index("inference_requests_created_at_idx").on(t.createdAt),
    index("inference_requests_model_created_idx").on(t.resolvedModel, t.createdAt),
    index("inference_requests_provider_created_idx").on(t.providerId, t.createdAt),
    index("inference_requests_status_created_idx").on(t.status, t.createdAt),
  ],
);

export type InferenceRequestRow = typeof inferenceRequests.$inferSelect;
export type NewInferenceRequestRow = typeof inferenceRequests.$inferInsert;
