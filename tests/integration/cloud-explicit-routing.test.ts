import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadTasks } from "../../benchmarks/lib/tasks.js";
import { Catalogue, catalogueEntrySchema, loadCatalogue, type CatalogueEntry } from "../../src/cloud/catalogue.js";
import { loadPriceSheet, PriceSheet } from "../../src/config/price-sheet.js";
import { CLOUD_ROUTING_CONFIG_PATH } from "../../src/config/env.js";
import { loadRoutingConfigFile } from "../../src/core/routing/routing.config.js";
import { priceTokens } from "../../src/pricing/cost-calculator.js";
import type { QualityScoresFile } from "../../src/core/routing/quality/quality-store.js";
import { answer, makeTenant, startCloudApp, testCatalogue, upstreamError, type CloudTestApp, type TestTenant } from "../helpers/cloud-app.js";

// GW-9 (contract C9, mode auto): a request that names a model may be served by a cheaper one of
// at least the same estimated quality, and always falls back to the named model.

const TOOLS = [{ type: "function", function: { name: "edit", parameters: { type: "object", properties: {} } } }];
/** Complex enough that balanced routing wants a large model. */
const HARD = [{ role: "user", content: "Prove that the halting problem is undecidable, step by step, then design a distributed consensus algorithm and analyse its complexity." }];
const base = testCatalogue();
/** The shared test catalogue plus a cheap large model: the one thing that can pass the guard against a large one. */
const VALUE = catalogueEntrySchema.parse({ ...base.find("claude-big")!, id: "claude-value", providerModelId: "claude-value", priceRef: "anthropic:claude-value" }) as CatalogueEntry;
const prices = (() => {
  const price = (provider: string, model: string, i: number, o: number) => ({
    provider,
    model,
    pricing: { inputPerMillionTokens: i, outputPerMillionTokens: o, currency: "USD" as const, version: "test", source: "test", sourceUrl: "https://example.test/pricing", verifiedAt: "2026-12-17" },
  });
  return new PriceSheet([
    price("openai", "gpt-big", 10, 30),
    price("openai", "gpt-small", 0.1, 0.4),
    price("openai", "gpt-legacy", 5, 15),
    price("anthropic", "claude-big", 15, 75),
    price("anthropic", "claude-small", 0.5, 2),
    price("anthropic", "claude-value", 2, 6),
  ]);
})();
const catalogue = new Catalogue([...base.entries, VALUE], prices);

/** The cloud config, letting tier labels count as quality: what these tests' models have. */
const TIERS_COUNT = (() => {
  const cfg = loadRoutingConfigFile(CLOUD_ROUTING_CONFIG_PATH);
  return { ...cfg, cloud: { ...cfg.cloud, requireMeasuredQuality: false } };
})();

let cloud: CloudTestApp;
let pro: TestTenant, free: TestTenant, openaiOnly: TestTenant;
beforeAll(async () => {
  const over = { mode: "auto", strategy: "cheapest" };
  pro = makeTenant("pro", ["openai", "anthropic", "custom"], over);
  free = makeTenant("free", ["openai", "anthropic"], { ...over, effective_plan: "free" });
  openaiOnly = makeTenant("openai-only", ["openai"], over);
  cloud = await startCloudApp({ tenants: [pro, free, openaiOnly], catalogue, app: { routing: TIERS_COUNT } });
});
afterAll(async () => {
  await cloud.app.close();
});
beforeEach(async () => {
  await cloud.settle();
  cloud.respond(null);
  cloud.calls.length = cloud.records.length = cloud.decisions.length = 0;
});
/** A tenant of its own, so failures in one test don't move another's health or statistics. */
const fresh = (over: Parameters<typeof makeTenant>[2] = {}, providers: Parameters<typeof makeTenant>[1] = ["openai", "anthropic"]) => {
  const t = makeTenant("fresh", providers, { mode: "auto", strategy: "quality_first", ...over });
  cloud.tenants.push(t);
  return t;
};
const served = (h: Record<string, unknown>) => [h["x-routy-model"], h["x-routy-routing-mode"]];

describe("mode auto, a named model", () => {
  it("the cheapest strategy's choice is of lower quality: the named model is served", async () => {
    const res = await cloud.chat(pro, { model: "gpt-big" });
    expect([res.statusCode, ...served(res.headers)]).toEqual([200, "gpt-big", "routed"]);
    await cloud.settle();
    const d = cloud.decisions[0]!;
    expect(d).toMatchObject({ mode: "routed", requestedModel: "gpt-big", selectedModel: "gpt-big", executedModel: "gpt-big", shadowAgreement: true, shadowCostDeltaUsd: 0 });
    expect(d.candidates.find((c) => c.modelId === "gpt-small")!.rejectionReasons).toEqual(["quality_guard"]);
    expect(d.reasons.join("\n")).toContain("quality guard:");
  });

  it("an equal, cheaper model is served, on the tenant's own key, and the saving is measured", async () => {
    const t = fresh({ strategy: "balanced" });
    const res = await cloud.chat(t, { model: "claude-big", messages: HARD });
    expect(served(res.headers)).toEqual(["claude-value", "routed"]);
    expect(res.json().model).toBe("claude-value");
    expect(cloud.calls).toEqual([{ provider: "anthropic", apiKey: t.providerKeys.anthropic, model: "claude-value", stream: false }]);
    await cloud.settle();
    const d = cloud.decisions[0]!;
    expect(d).toMatchObject({ mode: "routed", requestedModel: "claude-big", executedModel: "claude-value", shadowAgreement: false, shadowCostDeltaSource: "measured" });
    // 1,000 tokens in, 100 out: 2/6 instead of 15/75 USD per million.
    expect(d.shadowCostDeltaUsd).toBeCloseTo((1000 * (2 - 15) + 100 * (6 - 75)) / 1e6, 9);
    expect(cloud.records[0]).toMatchObject({ requestedModel: "claude-big", resolvedModel: "claude-value" });
  });

  it("any failure before the response goes back to the named model, streaming or not, whatever it was", async () => {
    for (const status of [500, 429, 400, 401, 404]) {
      for (const stream of [false, true]) {
        // Two providers, so a rejected or rate-limited key is not also the named model's.
        const t = fresh({ strategy: "balanced" });
        cloud.calls.length = 0;
        cloud.respond((c) => (c.model === "claude-value" ? upstreamError(status) : answer(c)));
        const res = await cloud.chat(t, { model: "gpt-big", stream, messages: HARD });
        expect([res.statusCode, ...served(res.headers)], `${status} ${stream}`).toEqual([200, "gpt-big", "routed"]);
        expect(cloud.calls.map((c) => c.model), `${status} ${stream}`).toEqual(["claude-value", "gpt-big"]);
      }
    }
  });

  it("the named model is the only fallback, and its own error is the one returned", async () => {
    const t = fresh({ strategy: "balanced" });
    cloud.respond(() => upstreamError(503));
    const res = await cloud.chat(t, { model: "claude-big", messages: HARD });
    expect([res.statusCode, res.json().error.code]).toEqual([503, "provider_unavailable"]);
    expect(cloud.calls.map((c) => c.model)).toEqual(["claude-value", "claude-big"]);
    await cloud.settle();
    expect(cloud.decisions[0]).toMatchObject({ fallbackOccurred: true, executedModel: "claude-big", inferenceStatus: "error" });
  });

  it("models Routy knows too little about are served as named: custom, unlisted", async () => {
    for (const model of ["fake/any-model", "gpt-unlisted"]) {
      const res = await cloud.chat(pro, { model });
      expect([res.statusCode, ...served(res.headers)]).toEqual([200, model, "routed"]);
    }
    expect(cloud.calls.map((c) => c.model)).toEqual(["any-model", "gpt-unlisted"]);
  });

  it("Free behaves as shadow; a client can opt a request out with routing.mode fixed", async () => {
    expect(served((await cloud.chat(free, { model: "claude-big" })).headers)).toEqual(["claude-big", "shadow"]);
    expect(served((await cloud.chat(pro, { model: "claude-big", routing: { mode: "fixed" } })).headers)).toEqual(["claude-big", "fixed"]);
  });

  it('"auto" is still plain automatic routing', async () => {
    expect(served((await cloud.chat(openaiOnly, { model: "auto" })).headers)).toEqual(["gpt-small", "intelligent"]);
  });

  it("the named model's own limits still apply before anything is replaced", async () => {
    const res = await cloud.chat(pro, { model: "gpt-big", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/a.png" } }] }] });
    expect([res.statusCode, res.json().error.code]).toEqual([400, "capability_not_supported"]);
  });

  it("a request with cache_control stays on Anthropic", async () => {
    const t = fresh({ strategy: "balanced" });
    const call = (cached: boolean) =>
      cloud.app.inject({
        method: "POST",
        url: "/v1/messages",
        headers: { "x-api-key": t.key, "anthropic-version": "2023-06-01" },
        payload: { model: "claude-big", max_tokens: 100, system: [{ type: "text", text: "rules", ...(cached ? { cache_control: { type: "ephemeral" } } : {}) }], messages: [{ role: "user", content: "hi" }] },
      });
    expect((await call(true)).statusCode).toBe(200);
    await cloud.settle();
    for (const c of cloud.decisions[0]!.candidates.filter((x) => x.providerId === "openai")) expect(c.rejectionReasons).toEqual(["missing_capability:documents"]);
    await call(false);
    await cloud.settle();
    expect(cloud.decisions[1]!.candidates.some((x) => x.rejectionReasons.includes("missing_capability:documents"))).toBe(false);
  });

  it("a session stays on a model the guard allows, and follows the fallback to the named one", async () => {
    const t = fresh({ strategy: "balanced" });
    const headers = { "x-routy-session-id": "agent" };
    const turn = async () => {
      const res = await cloud.chat(t, { model: "claude-big", messages: HARD, tools: TOOLS }, headers);
      return [res.headers["x-routy-model"], res.headers["x-routy-session-action"]];
    };
    expect(await turn()).toEqual(["claude-value", "initial"]);
    expect(await turn()).toEqual(["claude-value", "retain"]);
    cloud.respond((c) => (c.model === "claude-value" ? upstreamError(500) : answer(c)));
    expect(await turn()).toEqual(["claude-big", "forced_switch"]);
  });
});

describe("the shipped config: only measured quality counts", () => {
  const start = (qualityScores: QualityScoresFile | null) => {
    const t = makeTenant("measured", ["openai", "anthropic"], { mode: "auto", strategy: "balanced" });
    return startCloudApp({ tenants: [t], catalogue, app: { qualityScores } }).then((app) => ({ app, t }));
  };
  const scores = (models: Record<string, number>): QualityScoresFile => ({
    version: "1",
    generatedAt: "2026-12-17",
    source: "benchmark_dev",
    datasetVersion: "v1",
    split: "dev",
    models: Object.fromEntries(Object.entries(models).map(([id, passed]) => [id, { overall: { passed, total: 100 }, categories: {} }])),
  });

  it.each([
    ["nothing measured (tiers only)", null, "claude-big"],
    ["only the replacement measured", scores({ "claude-value": 95 }), "claude-big"],
    ["both measured, the cheaper one as good", scores({ "claude-value": 90, "claude-big": 90, "gpt-big": 10 }), "claude-value"],
    ["both measured, the cheaper one worse", scores({ "claude-value": 80, "claude-big": 90, "gpt-big": 10 }), "claude-big"],
  ])("%s", async (_name, file, expected) => {
    const { app, t } = await start(file);
    try {
      expect(served((await app.chat(t, { model: "claude-big", messages: HARD })).headers)).toEqual([expected, "routed"]);
    } finally {
      await app.app.close();
    }
  });
});

describe("on the benchmark's development tasks, with the real catalogue and tiers as quality", () => {
  // cheapest is the strategy whose choices the guard must refuse; balanced the one that replaces most.
  it.each(["balanced", "cheapest"])("%s saves measured cost and never serves a model of lower estimated quality", async (strategy) => {
    const real = loadCatalogue(loadPriceSheet("config/price-sheet.json"));
    const t = makeTenant("bench", ["openai", "anthropic", "google", "deepinfra"], { mode: "auto", strategy });
    const app = await startCloudApp({ tenants: [t], catalogue: real, app: { routing: TIERS_COUNT } });
    try {
      const named = ["gpt-5.5", "gpt-5.4-mini", "gpt-4o", "claude-opus-5-5", "claude-haiku-5-5", "gemini-4-neon"];
      // Development split only: the holdouts stay unseen.
      const tasks = ["v1", "v2"].flatMap((v) => loadTasks(v)).filter((x) => x.split === "dev");
      expect(tasks.length).toBeGreaterThanOrEqual(8);
      for (const task of tasks) for (const model of named) expect((await app.chat(t, { model, messages: [{ role: "user", content: task.renderedPrompt }] })).statusCode, `${task.id} ${model}`).toBe(200);
      await app.settle();
      expect(app.decisions).toHaveLength(tasks.length * named.length);
      const usd = (id: string) => priceTokens({ inputTokens: 1000, outputTokens: 100 }, real.pricingOf(real.find(id)!)!).usd;
      let saved = 0;
      for (const d of app.decisions) {
        if (d.executedModel === d.requestedModel) continue;
        const [s, r] = [d.executedModel!, d.requestedModel!].map((id) => d.candidates.find((c) => c.modelId === id)!);
        expect(s!.qualityScore!, `${r!.modelId} -> ${s!.modelId}`).toBeGreaterThanOrEqual(r!.qualityScore!);
        // The stored saving is the served call's tokens at both prices.
        expect(d.shadowCostDeltaUsd).toBeCloseTo(usd(s!.modelId) - usd(r!.modelId), 9);
        saved -= d.shadowCostDeltaUsd!;
      }
      expect(saved).toBeGreaterThan(0);
    } finally {
      await app.app.close();
    }
  }, 60_000);
});
