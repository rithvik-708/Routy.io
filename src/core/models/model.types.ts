import { z } from "zod";

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/\-]{0,127}$/;

export const pricingSchema = z
  .object({
    inputPerMillionTokens: z.number().nonnegative(),
    outputPerMillionTokens: z.number().nonnegative(),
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
      })
      .strict(),
    contextWindow: z.number().int().positive().optional(),
    /** null = pricing unknown: costs are not estimated for this model. */
    pricing: pricingSchema.nullable().default(null),
    enabled: z.boolean().default(true),
  })
  .strict();

export const modelsFileSchema = z
  .object({
    models: z.array(modelConfigSchema),
  })
  .strict();

export type ModelPricing = z.infer<typeof pricingSchema>;
export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type ModelConfigInput = z.input<typeof modelConfigSchema>;
