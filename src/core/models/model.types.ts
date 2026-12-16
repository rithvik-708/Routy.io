import { z } from "zod";

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/\-]{0,127}$/;

export const pricingSchema = z
  .object({
    inputPerMillionTokens: z.number().nonnegative(),
    outputPerMillionTokens: z.number().nonnegative(),
    /**
     * Price of input tokens read from the provider's prompt cache (e.g. ~10% of input on
     * Claude and OpenAI). Omitted: cached reads are priced at the full input price and the
     * cost status says so (`estimated_without_cache_prices`).
     */
    cacheReadPerMillionTokens: z.number().nonnegative().optional(),
    /**
     * Price of input tokens written to the prompt cache (Anthropic: 1.25x input for the
     * 5-minute cache). Omitted: cache writes are priced at the full input price.
     */
    cacheWritePerMillionTokens: z.number().nonnegative().optional(),
    currency: z.literal("USD"),
    /** Identifies the price sheet used, e.g. "openai-2026-11-01"; stored with every cost. */
    version: z.string().min(1),
    /** Where the price came from (URL or note). Required so prices are traceable. */
    source: z.string().min(1),
    /** Authoritative price-sheet URL, when there is one. */
    sourceUrl: z.url().optional(),
    /** Date the price takes effect (ISO date). */
    effectiveFrom: z.iso.date().optional(),
    /** Date someone checked the price against the source (ISO date). */
    verifiedAt: z.iso.date().optional(),
    /** "verified" only when checked against an authoritative source; anything else is unverified. */
    verificationStatus: z.enum(["verified", "unverified"]).optional(),
  })
  .strict();

const timeoutMs = z.number().int().min(1_000).max(900_000);

/**
 * Per-model upstream timeouts. Each one overrides REQUEST_TIMEOUT_MS for this model
 * only; an omitted one falls back to it.
 */
export const modelTimeoutsSchema = z
  .object({
    /** Streaming: from sending the request until the first byte of the response body (headers included). */
    firstByteMs: timeoutMs.optional(),
    /** Streaming: the longest gap allowed between body chunks after the first one. */
    idleMs: timeoutMs.optional(),
    /**
     * Non-streaming: total time for the whole response. Defaults to the larger of
     * REQUEST_TIMEOUT_MS and firstByteMs, because a non-streaming response can only
     * start once generation has finished.
     */
    totalMs: timeoutMs.optional(),
  })
  .strict();

export const modelConfigSchema = z
  .object({
    id: z.string().regex(MODEL_ID, "model ids may contain letters, digits and . _ : / -"),
    aliases: z.array(z.string().regex(MODEL_ID)).default([]),
    providerId: z.string().min(1),
    providerModelId: z.string().min(1),
    displayName: z.string().optional(),
    capabilities: z
      .object({
        streaming: z.boolean(),
        toolCalling: z.boolean(),
        jsonMode: z.boolean(),
        vision: z.boolean().default(false),
        /** Anthropic document blocks (PDFs, text documents). Only honoured on a provider of kind "anthropic" (#136). */
        documents: z.boolean().default(false),
      })
      .strict(),
    contextWindow: z.number().int().positive().optional(),
    /** null = pricing unknown: costs are not estimated for this model. */
    pricing: pricingSchema.nullable().default(null),
    /**
     * Take pricing from config/price-sheet.json instead: "provider:model", e.g.
     * "deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo". Leave pricing null when set.
     */
    priceRef: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}:.+$/, "priceRef is \"provider:model\"").optional(),
    enabled: z.boolean().default(true),
    timeouts: modelTimeoutsSchema.optional(),
  })
  .strict();

export const modelsFileSchema = z
  .object({
    models: z.array(modelConfigSchema),
  })
  .strict();

export type ModelPricing = z.infer<typeof pricingSchema>;
export type ModelTimeouts = z.infer<typeof modelTimeoutsSchema>;
export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type ModelConfigInput = z.input<typeof modelConfigSchema>;
