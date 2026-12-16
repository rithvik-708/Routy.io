import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyPriceSheet, loadPriceSheet, priceSheetSchema, PriceSheet } from "../../src/config/price-sheet.js";
import { modelConfigSchema } from "../../src/core/models/model.types.js";

const raw = JSON.parse(readFileSync("config/price-sheet.json", "utf8"));

describe("shipped price sheet (#129)", () => {
  it("validates, and every entry has sourceUrl and verifiedAt", () => {
    const sheet = loadPriceSheet("config/price-sheet.json");
    expect(sheet.entries.length).toBeGreaterThan(20);
    for (const e of sheet.entries) {
      expect(e.pricing.sourceUrl, `${e.provider}:${e.model}`).toMatch(/^https:\/\//);
      expect(e.pricing.verifiedAt, `${e.provider}:${e.model}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("fails when an entry lacks verifiedAt or sourceUrl", () => {
    const first = raw.entries[0];
    const { verifiedAt: _v, ...noDate } = first.pricing;
    const { sourceUrl: _s, ...noUrl } = first.pricing;
    expect(priceSheetSchema.safeParse({ entries: [{ ...first, pricing: noDate }] }).success).toBe(false);
    expect(priceSheetSchema.safeParse({ entries: [{ ...first, pricing: noUrl }] }).success).toBe(false);
  });

  it("covers the providers applications commonly pay for", () => {
    const providers = new Set(raw.entries.map((e: { provider: string }) => e.provider));
    for (const p of ["openai", "anthropic", "google", "deepinfra"]) expect(providers.has(p)).toBe(true);
  });

  it("cache-read prices are below input prices wherever both are set", () => {
    for (const e of raw.entries) {
      if (e.pricing.cacheReadPerMillionTokens !== undefined) {
        expect(e.pricing.cacheReadPerMillionTokens, `${e.provider}:${e.model}`).toBeLessThan(e.pricing.inputPerMillionTokens);
      }
    }
  });

  it("rejects duplicate entries", () => {
    expect(priceSheetSchema.safeParse({ entries: [raw.entries[0], raw.entries[0]] }).success).toBe(false);
  });
});

describe("models.json priceRef", () => {
  const sheet = new PriceSheet(loadPriceSheet("config/price-sheet.json").entries);
  const base = { id: "m", providerId: "deepinfra", providerModelId: "x", capabilities: { streaming: true, toolCalling: true, jsonMode: true } };

  it("fills pricing from the sheet", () => {
    const m = modelConfigSchema.parse({ ...base, priceRef: "openai:gpt-4.1-mini" });
    const [out] = applyPriceSheet([m], sheet);
    expect(out!.pricing?.inputPerMillionTokens).toBe(0.4);
    expect(out!.pricing?.cacheReadPerMillionTokens).toBe(0.1);
  });

  it("rejects an unknown reference and pricing + priceRef together", () => {
    const unknown = modelConfigSchema.parse({ ...base, priceRef: "openai:no-such-model" });
    expect(() => applyPriceSheet([unknown], sheet)).toThrow(/not in the price sheet/);
    const both = modelConfigSchema.parse({
      ...base,
      priceRef: "openai:gpt-4.1-mini",
      pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 1, currency: "USD", version: "v", source: "s" },
    });
    expect(() => applyPriceSheet([both], sheet)).toThrow(/both pricing and priceRef/);
  });

  it("the shipped models.json still loads with the sheet applied", async () => {
    const { loadModelsFile } = await import("../../src/config/models.js");
    expect(() => applyPriceSheet(loadModelsFile("config/models.json"), sheet)).not.toThrow();
  });
});
