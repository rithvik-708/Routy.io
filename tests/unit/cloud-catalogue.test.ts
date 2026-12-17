import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { catalogueSchema, loadCatalogue } from "../../src/cloud/catalogue.js";
import { resolveModel } from "../../src/cloud/resolve-model.js";
import { loadPriceSheet } from "../../src/config/price-sheet.js";

// The shipped config/catalogue.json (GW-3): it must load against the shipped price sheet and keep its rules.

const prices = loadPriceSheet();
const catalogue = loadCatalogue(prices);
const raw = JSON.parse(readFileSync("config/catalogue.json", "utf8")) as { models: Array<{ priceRef: string | null }> };
const sheet = JSON.parse(readFileSync("config/price-sheet.json", "utf8")) as { entries: Array<{ provider: string; model: string }> };

describe("config/catalogue.json", () => {
  it("parses strictly and loads against config/price-sheet.json", () => {
    expect(catalogueSchema.safeParse(raw).success).toBe(true);
    expect(catalogue.entries.length).toBeGreaterThan(0);
  });

  it("covers every model in the price sheet, each pointing at its own price", () => {
    for (const { provider, model } of sheet.entries) {
      const entry = catalogue.entries.find((e) => e.provider === provider && e.providerModelId === model);
      expect(entry, `${provider}:${model}`).toBeDefined();
      expect(entry!.priceRef).toBe(`${provider}:${model}`);
      expect(catalogue.pricingOf(entry!)).not.toBeNull();
    }
  });

  it("routes automatically only priced models with tool calling", () => {
    const routable = catalogue.entries.filter((e) => e.routing.routable);
    expect(routable.length).toBeGreaterThan(0);
    for (const e of routable) {
      expect(e.priceRef, e.id).not.toBeNull();
      expect(e.capabilities.toolCalling, e.id).toBe(true);
    }
  });

  it("never invents a price: unpriced entries have no priceRef and price to null", () => {
    for (const e of catalogue.entries.filter((x) => x.priceRef === null)) {
      expect(catalogue.pricingOf(e), e.id).toBeNull();
      expect(e.routing.routable, e.id).toBe(false);
    }
  });

  it("records when and where every entry was checked", () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const e of catalogue.entries) {
      expect(e.verifiedAt <= today, e.id).toBe(true);
      expect(e.sources.length, e.id).toBeGreaterThan(0);
      for (const s of e.sources) expect(s.startsWith("https://"), `${e.id} ${s}`).toBe(true);
    }
  });

  it("resolves every catalogue id and alias to its own provider", () => {
    const credentials = (["openai", "anthropic", "google", "deepinfra"] as const).map((provider) => ({
      id: provider,
      slug: provider,
      provider,
      environmentId: null,
    }));
    for (const e of catalogue.entries) {
      for (const name of [e.id, ...e.aliases]) {
        const r = resolveModel(name, credentials, catalogue);
        expect(r, name).toMatchObject({ kind: "model", upstreamModel: e.providerModelId });
        if (r.kind === "model") expect(r.credential.provider, name).toBe(e.provider);
      }
    }
  });
});
