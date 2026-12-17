import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { ConfigError } from "../config/env.js";
import type { PriceSheet } from "../config/price-sheet.js";
import type { ModelConfig, ModelPricing } from "../core/models/model.types.js";
import { isProviderPresetId, type ProviderPresetId } from "./provider-presets.js";

/**
 * Routy Cloud's model catalogue (config/catalogue.json): the models Routy knows by name, which
 * provider serves each, what it supports and where its price is. A tenant can use any model
 * its providers serve; the catalogue only adds names, capabilities and prices (contract C11.6).
 */

const MODEL_ID = /^[A-Za-z0-9._:/-]{1,200}$/;

export const catalogueEntrySchema = z
  .object({
    /** Routy's id for the model (what clients send). */
    id: z.string().regex(MODEL_ID),
    aliases: z.array(z.string().regex(MODEL_ID)).default([]),
    /** A C7 preset id (never `custom`). */
    provider: z.string().refine((p) => isProviderPresetId(p) && p !== "custom", "a C7 preset id other than custom"),
    /** The provider's API model id. */
    providerModelId: z.string().min(1).max(200),
    displayName: z.string().min(1),
    capabilities: z
      .object({ streaming: z.boolean(), toolCalling: z.boolean(), jsonMode: z.boolean(), vision: z.boolean() })
      .strict(),
    contextWindow: z.number().int().positive().nullable(),
    /** "provider:model" in config/price-sheet.json, or null when no verified price exists (unpriced). */
    priceRef: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}:.+$/).nullable(),
    routing: z
      .object({
        tier: z.enum(["small", "medium", "large"]),
        relativeCost: z.number().positive().optional(),
        fallbackLatencyMs: z.number().int().positive().optional(),
        /** Candidate for automatic routing: only with a price and confirmed tool calling. */
        routable: z.boolean(),
      })
      .strict(),
    enabled: z.boolean().default(true),
    /** When the entry's facts were last checked against the provider's docs. */
    verifiedAt: z.iso.date(),
    /** Where the facts were read. */
    sources: z.array(z.url()).min(1),
    note: z.string().optional(),
  })
  .strict()
  .refine((e) => !e.routing.routable || (e.priceRef !== null && e.capabilities.toolCalling), {
    message: "routable needs a price (priceRef) and tool calling",
    path: ["routing", "routable"],
  });

export const catalogueSchema = z.object({ $comment: z.string().optional(), models: z.array(catalogueEntrySchema) }).strict();

export type CatalogueEntry = z.infer<typeof catalogueEntrySchema> & { provider: ProviderPresetId };

export class Catalogue {
  readonly #byName = new Map<string, CatalogueEntry>();
  readonly #pricing = new Map<string, ModelPricing>();

  constructor(
    readonly entries: readonly CatalogueEntry[],
    private readonly prices: PriceSheet,
  ) {
    for (const e of entries) {
      for (const name of [e.id, ...e.aliases]) {
        if (this.#byName.has(name)) throw new ConfigError(`catalogue: '${name}' is used by two entries`);
        this.#byName.set(name, e);
      }
      if (e.priceRef) {
        const p = prices.getRef(e.priceRef);
        if (!p) throw new ConfigError(`catalogue: '${e.id}' has priceRef '${e.priceRef}', which is not in the price sheet`);
        this.#pricing.set(e.id, p.pricing);
      }
    }
  }

  /** The enabled entry with this id or alias (case-sensitive). */
  find(name: string): CatalogueEntry | undefined {
    const e = this.#byName.get(name);
    return e?.enabled ? e : undefined;
  }

  /** Enabled entries, in file order. */
  enabled(): CatalogueEntry[] {
    return this.entries.filter((e) => e.enabled);
  }

  pricingOf(entry: CatalogueEntry): ModelPricing | null {
    return this.#pricing.get(entry.id) ?? null;
  }

  /** A model forwarded without a catalogue entry is priced only if the price sheet knows (provider, model). */
  priceFor(provider: string, upstreamModel: string): ModelPricing | null {
    return this.prices.get(provider, upstreamModel)?.pricing ?? null;
  }

  /** The ModelConfig InferenceService uses for a catalogue entry served by `providerId` (the credential's slug). */
  toModelConfig(entry: CatalogueEntry, providerId: string): ModelConfig {
    return {
      id: entry.id,
      aliases: entry.aliases,
      providerId,
      providerModelId: entry.providerModelId,
      displayName: entry.displayName,
      capabilities: { ...entry.capabilities, documents: entry.provider === "anthropic" },
      ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
      pricing: this.pricingOf(entry),
      enabled: true,
    };
  }
}

export const DEFAULT_CATALOGUE_PATH = "config/catalogue.json";

export function loadCatalogue(prices: PriceSheet, path: string = DEFAULT_CATALOGUE_PATH): Catalogue {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new ConfigError(`Model catalogue not found: ${abs}`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new ConfigError(`Model catalogue ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = catalogueSchema.safeParse(json);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(`Invalid model catalogue ${abs}:\n${lines.join("\n")}`);
  }
  return new Catalogue(parsed.data.models as CatalogueEntry[], prices);
}
