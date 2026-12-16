import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { pricingSchema, type ModelConfig, type ModelPricing } from "../core/models/model.types.js";
import { ConfigError } from "./env.js";

/**
 * A price-sheet entry. Stricter than a model's `pricing`: every price must be traceable to the
 * page it came from and the date someone checked it.
 */
export const priceSheetEntrySchema = z
  .object({
    /** Provider as the customer pays it: openai, anthropic, google, deepinfra, together, ... */
    provider: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    /** The provider's API model id. */
    model: z.string().min(1).max(200),
    pricing: pricingSchema.extend({ sourceUrl: z.url(), verifiedAt: z.iso.date() }),
    /** Tiers, exceptions or scheduled changes that the numbers above do not capture. */
    note: z.string().optional(),
  })
  .strict();

export const priceSheetSchema = z
  .object({ $comment: z.string().optional(), entries: z.array(priceSheetEntrySchema) })
  .strict()
  .superRefine((s, ctx) => {
    const seen = new Set<string>();
    s.entries.forEach((e, i) => {
      const k = priceKey(e.provider, e.model);
      if (seen.has(k)) ctx.addIssue({ code: "custom", path: ["entries", i], message: `duplicate entry ${k}` });
      seen.add(k);
    });
  });

export type PriceSheetEntry = z.infer<typeof priceSheetEntrySchema>;

export const priceKey = (provider: string, model: string) => `${provider}:${model}`;

export class PriceSheet {
  private readonly byKey: Map<string, PriceSheetEntry>;
  constructor(readonly entries: readonly PriceSheetEntry[]) {
    this.byKey = new Map(entries.map((e) => [priceKey(e.provider, e.model), e]));
  }
  /** Exact provider + model id lookup. */
  get(provider: string, model: string): PriceSheetEntry | undefined {
    return this.byKey.get(priceKey(provider, model));
  }
  /** Lookup by "provider:model" (the form models.json uses in priceRef). */
  getRef(ref: string): PriceSheetEntry | undefined {
    return this.byKey.get(ref);
  }
}

export const DEFAULT_PRICE_SHEET_PATH = "config/price-sheet.json";

/** Load and validate the price sheet. A missing file at the default path is an empty sheet. */
export function loadPriceSheet(path: string = DEFAULT_PRICE_SHEET_PATH): PriceSheet {
  const abs = resolve(path);
  if (!existsSync(abs)) {
    if (path === DEFAULT_PRICE_SHEET_PATH) return new PriceSheet([]);
    throw new ConfigError(`Price sheet not found: ${abs} (PRICE_SHEET_PATH)`);
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new ConfigError(`Price sheet ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = priceSheetSchema.safeParse(json);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(`Invalid price sheet ${abs}:\n${lines.join("\n")}`);
  }
  return new PriceSheet(parsed.data.entries);
}

/**
 * Fill `pricing` for models that reference a price-sheet entry (`priceRef: "provider:model"`).
 * A model may set pricing or priceRef, not both; an unknown reference is a configuration error.
 */
export function applyPriceSheet(models: readonly ModelConfig[], sheet: PriceSheet): ModelConfig[] {
  return models.map((m) => {
    if (!m.priceRef) return m;
    if (m.pricing) throw new ConfigError(`Model '${m.id}' sets both pricing and priceRef; use one`);
    const entry = sheet.getRef(m.priceRef);
    if (!entry) throw new ConfigError(`Model '${m.id}' has priceRef '${m.priceRef}', which is not in the price sheet`);
    const pricing: ModelPricing = entry.pricing;
    return { ...m, pricing };
  });
}
