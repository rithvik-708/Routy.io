import { describe, expect, it } from "vitest";
import { NoEligibleModelError, StrategyUnavailableError } from "../../../src/core/routing/routing.engine.js";
import type { QualityScoresFile } from "../../../src/core/routing/quality/quality-store.js";
import { FIXTURE_MODELS, makeEngine, price, req, TOOLS } from "./helpers.js";

const evalOf = (d: { candidateModels: Array<{ modelId: string }> }, id: string) => d.candidateModels.find((c) => c.modelId === id) as any;

async function rejections(engine: ReturnType<typeof makeEngine>["engine"], r: ReturnType<typeof req>, strategy = "balanced") {
  try {
    const d = await engine.decide(r, { mode: "intelligent", strategy, decisionId: "rd_t" });
    return Object.fromEntries(d.candidateModels.map((c) => [c.modelId, c.rejectionReasons]));
  } catch (err) {
    if (err instanceof NoEligibleModelError) return Object.fromEntries(err.evaluations.map((c) => [c.modelId, c.rejectionReasons]));
    throw err;
  }
}

describe("candidate filtering", () => {
  it("rejects disabled models and unconfigured providers with explicit reasons", async () => {
    const { engine } = makeEngine();
    const r = await rejections(engine, req("hello there"));
    expect(r["off"]).toEqual(["model_disabled"]);
    expect(r["orphan"]).toEqual(["provider_not_configured"]);
    expect(r["small"]).toEqual([]);
  });

  it("enforces tool-calling, streaming and JSON requirements", async () => {
    const { engine } = makeEngine();
    const r = await rejections(engine, req("read the file", { tools: TOOLS, stream: true, responseFormat: "json_object" }));
    expect(r["no-tools"]).toEqual(["missing_capability:streaming", "missing_capability:tool_calling", "missing_capability:json_mode"]);
    expect(r["small"]).toEqual(["missing_capability:json_mode"]);
    expect(r["medium"]).toEqual([]);
  });

  it("never selects a cheaper model that lacks tool calling", async () => {
    const models = [
      { id: "cheap-no-tools", providerId: "p1", providerModelId: "a", capabilities: { streaming: true, toolCalling: false, jsonMode: false }, pricing: price(0.01, 0.01) },
      { id: "pricey-tools", providerId: "p1", providerModelId: "b", capabilities: { streaming: true, toolCalling: true, jsonMode: false }, pricing: price(5, 15) },
    ];
    const { engine } = makeEngine({ models, config: { models: {} } });
    const d = await engine.decide(req("use the tool", { tools: TOOLS }), { mode: "intelligent", strategy: "cheapest", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("pricey-tools");
    expect(evalOf(d, "cheap-no-tools").rejectionReasons).toEqual(["missing_capability:tool_calling"]);
  });

  it("applies provider and model exclusions", async () => {
    const { engine } = makeEngine();
    const r = await rejections(engine, req("hi", { constraints: { excludedProviderIds: ["p2"], excludedModelIds: ["small"] } }));
    expect(r["large"]).toEqual(["provider_excluded"]);
    expect(r["small"]).toEqual(["model_excluded"]);
    expect(r["medium"]).toEqual([]);
  });

  it("excludes unknown-price models under a cost limit and enforces the limit on known prices", async () => {
    const { engine } = makeEngine();
    const r = await rejections(engine, req("hi", { constraints: { maxEstimatedCostUsd: 0.0005 } }));
    expect(r["unpriced"]).toEqual(["cost_unknown_under_cost_constraint"]);
    expect(r["large"]).toEqual(["cost_exceeds_limit"]);
    expect(r["small"]).toEqual([]);
  });

  it("fails with no eligible model when every price is unknown and a cost limit is set", async () => {
    const models = FIXTURE_MODELS.map((m) => ({ ...m, pricing: null }));
    const { engine } = makeEngine({ models });
    await expect(engine.decide(req("hi", { constraints: { maxEstimatedCostUsd: 1 } }), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" })).rejects.toBeInstanceOf(
      NoEligibleModelError,
    );
  });

  it("applies latency and quality constraints", async () => {
    const { engine } = makeEngine({ config: { models: { small: { tier: "small", fallbackLatencyMs: 1000 }, medium: { tier: "medium", fallbackLatencyMs: 20000 }, large: { tier: "large" }, unpriced: {} } } });
    const r = await rejections(engine, req("hi", { constraints: { maxLatencyMs: 5000, minQualityScore: 0.5 } }));
    expect(r["medium"]).toEqual(["latency_exceeds_limit"]);
    expect(r["unpriced"]).toEqual(["latency_exceeds_limit", "quality_unknown_under_quality_constraint"]);
    expect(r["small"]).toEqual([]);
    const r2 = await rejections(engine, req("hi", { constraints: { minQualityScore: 0.7 } }));
    expect(r2["small"]).toEqual(["quality_below_minimum"]);
  });

  it("rejects models whose context window is too small", async () => {
    const models = [
      { id: "tiny-ctx", providerId: "p1", providerModelId: "t", capabilities: { streaming: true, toolCalling: true, jsonMode: false }, contextWindow: 100 },
      { id: "big-ctx", providerId: "p1", providerModelId: "b", capabilities: { streaming: true, toolCalling: true, jsonMode: false } },
    ];
    const { engine } = makeEngine({ models, config: { models: {} } });
    const r = await rejections(engine, req("word ".repeat(500)));
    expect(r["tiny-ctx"]).toEqual(["context_window_exceeded"]);
  });

  it("excludes a down model during cooldown, then lets it back in half-open", async () => {
    const { engine, modelHealth } = makeEngine({ config: { health: { cooldownMs: 60_000 } } });
    for (let i = 0; i < 3; i++) modelHealth.recordFailure("small", "unavailable");
    const r = await rejections(engine, req("hi"));
    expect(r["small"]).toEqual(["model_down"]);

    const { engine: e2, modelHealth: h2 } = makeEngine({ config: { health: { cooldownMs: 0 } } });
    for (let i = 0; i < 3; i++) h2.recordFailure("small", "unavailable");
    const d = await e2.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(evalOf(d, "small").eligible).toBe(true);
  });

  it("keeps down models (with a penalty) rather than returning nothing", async () => {
    const models = [FIXTURE_MODELS[0]!];
    const { engine, modelHealth } = makeEngine({ models, config: { models: { small: { tier: "small" } } } });
    for (let i = 0; i < 3; i++) modelHealth.recordFailure("small", "timeout");
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("small");
    expect(d.reasons.join(" ")).toContain("marked down");
  });

  it("treats provider-wide failure as a penalty, not an exclusion", async () => {
    const { engine, providerHealth } = makeEngine();
    for (let i = 0; i < 5; i++) providerHealth.recordFailure("p1", "unavailable");
    const r = await rejections(engine, req("hi"));
    expect(r["small"]).toEqual([]);
  });
});

describe("strategies", () => {
  it("cheapest picks the lowest estimated cost and ranks unknown prices last", async () => {
    const { engine } = makeEngine();
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "cheapest", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("small");
    // unknown prices last, in the safe order (estimated latency, then id)
    expect(d.ranking).toEqual(["small", "medium", "large", "unpriced", "no-tools"]);
    expect(d.costKnown).toBe(true);
    expect(d.estimatedCostUsd).toBeGreaterThan(0);
  });

  // Issue #6 (R-06): without prices, cheapest used to serve the safe default model ("always laguna").
  describe("cheapest without verified prices", () => {
    const unpriced = FIXTURE_MODELS.map((m) => ({ ...m, pricing: null }));

    it("refuses instead of serving the safe default when nothing has a price or a declared relative cost", async () => {
      const { engine } = makeEngine({ models: unpriced, config: { models: {}, safeDefaultModel: "large" } });
      const err = await engine.decide(req("hi"), { mode: "intelligent", strategy: "cheapest", decisionId: "rd_t" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StrategyUnavailableError);
      expect(err).toBeInstanceOf(NoEligibleModelError);
      expect((err as StrategyUnavailableError).strategy).toBe("cheapest");
      expect((err as StrategyUnavailableError).detail).toMatch(/has verified pricing or a declared relativeCost/);
      expect((err as StrategyUnavailableError).evaluations.length).toBeGreaterThan(0);
    });

    it("ranks by the declared relative cost times the request's estimated tokens, labelled as a proxy", async () => {
      const { engine } = makeEngine({
        models: unpriced,
        config: { safeDefaultModel: "large", models: { small: { tier: "small", relativeCost: 3 }, medium: { tier: "medium", relativeCost: 1 }, large: { tier: "large", relativeCost: 10 } } },
      });
      const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "cheapest", decisionId: "rd_t" });
      expect(d.selectedModel).toBe("medium");
      expect(d.strategy).toBe("cheapest (effective: cheapest:relative_cost)");
      expect(d.ranking.slice(0, 3)).toEqual(["medium", "small", "large"]);
      expect(d.costKnown).toBe(false);
      expect(d.estimatedCostUsd).toBeUndefined();
      expect(d.reasons.join(" ")).toContain("a proxy, not a price");
      const ev = evalOf(d, "medium");
      expect(ev.relativeCost).toBe(1);
      expect(ev.costProxyUnits).toBeGreaterThan(0);
      expect(evalOf(d, "large").costProxyUnits).toBeCloseTo(ev.costProxyUnits * 10, 2);
      // Models with neither a price nor a declared relative cost rank after the declared ones.
      expect(d.ranking.indexOf("unpriced")).toBeGreaterThan(2);
    });

    it("prefers verified prices over declared relative costs, never mixing the two bases", async () => {
      const models = FIXTURE_MODELS.map((m) => (m.id === "large" ? m : { ...m, pricing: null }));
      const { engine } = makeEngine({ models, config: { models: { small: { relativeCost: 0.001 }, large: { tier: "large" } } } });
      const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "cheapest", decisionId: "rd_t" });
      expect(d.selectedModel).toBe("large");
      expect(d.strategy).toBe("cheapest");
      expect(d.ranking.indexOf("small")).toBe(1); // the declared proxy orders the unpriced rest
    });
  });

  it("quality_first picks the best quality and flags tier heuristics as provisional", async () => {
    const { engine } = makeEngine();
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "quality_first", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("large");
    expect(d.qualitySource).toBe("tier_heuristic");
    expect(d.reasons.join(" ")).toContain("provisional");
  });

  it("quality_first prefers measured benchmark scores with enough samples", async () => {
    const quality: QualityScoresFile = {
      version: "t",
      generatedAt: "2026-12-06",
      source: "benchmark_dev",
      datasetVersion: "v1",
      split: "dev",
      models: {
        small: { overall: { passed: 9, total: 10 }, categories: {} },
        large: { overall: { passed: 2, total: 10 }, categories: {} },
      },
    };
    const { engine } = makeEngine({ quality });
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "quality_first", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("small");
    expect(d.qualitySource).toBe("benchmark_dev_overall");
    // smoothed toward the tier prior (0.55) with 2 pseudo-counts: (9 + 1.1) / 12
    expect(d.qualityScore).toBeCloseTo(10.1 / 12, 3);
  });

  it("quality falls back from too-few category samples to overall, then tier", async () => {
    const quality: QualityScoresFile = {
      version: "t",
      generatedAt: "x",
      source: "benchmark_dev",
      datasetVersion: "v1",
      split: "dev",
      models: { small: { overall: { passed: 1, total: 2 }, categories: { simple_qa: { passed: 1, total: 1 } } } },
    };
    const { engine } = makeEngine({ quality });
    const d = await engine.decide(req("What is 2 + 2?"), { mode: "intelligent", strategy: "quality_first", decisionId: "rd_t" });
    expect(evalOf(d, "small").qualitySource).toBe("tier_heuristic");
  });

  it("balanced records every score component and is complexity-aware", async () => {
    const { engine } = makeEngine();
    const simple = await engine.decide(req("What is the capital of France?"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    const hard = await engine.decide(req("Implement a concurrent, distributed job scheduler with retries in TypeScript. Steps:\n1. design\n2. implement\n3. test"), {
      mode: "intelligent",
      strategy: "balanced",
      decisionId: "rd_t",
    });
    expect(simple.selectedModel).toBe("small");
    // Higher complexity scales quality up: selection moves to stronger models.
    expect(hard.selectedModel).not.toBe("small");
    expect(hard.ranking.indexOf("large")).toBeLessThan(simple.ranking.indexOf("large"));
    expect(hard.ranking.indexOf("small")).toBeGreaterThan(simple.ranking.indexOf("small"));
    const comp = evalOf(simple, "small").components;
    for (const k of ["quality", "qualityTerm", "costNorm", "costTerm", "latencyNorm", "latencyTerm", "reliabilityTerm"]) expect(comp).toHaveProperty(k);
    expect(typeof evalOf(simple, "small").utilityScore).toBe("number");
  });

  it("balanced drops the cost term when no candidate has pricing", async () => {
    const models = FIXTURE_MODELS.map((m) => ({ ...m, pricing: null }));
    const { engine } = makeEngine({ models });
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(d.reasons.join(" ")).toContain("cost term dropped");
    for (const c of d.candidateModels.filter((c) => c.eligible)) expect(c.components?.["costTerm"]).toBe(0);
  });

  it("balanced penalises unknown cost when other candidates have verified prices", async () => {
    const { engine } = makeEngine();
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(evalOf(d, "unpriced").components.unknownCostPenalty).toBeGreaterThan(0);
    expect(evalOf(d, "medium").components.unknownCostPenalty).toBe(0);
  });

  it("balanced imputes the minimum known quality (never a maximum) for unscored models", async () => {
    const { engine } = makeEngine({ config: { models: { small: { tier: "small" }, large: { tier: "large" } } } });
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(evalOf(d, "unpriced").components.quality).toBeNull();
    expect(evalOf(d, "unpriced").components.qualityImputed).toBe(0.55);
  });

  it("balanced uses the safe order when no candidate has quality data", async () => {
    const { engine } = makeEngine({ config: { models: {}, safeDefaultModel: "medium" } });
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("medium");
    expect(d.strategy).toContain("safe_order");
  });

  it("breaks equal scores deterministically (cost, latency, then id)", async () => {
    const models = ["b-twin", "a-twin"].map((id) => ({
      id,
      providerId: "p1",
      providerModelId: id,
      capabilities: { streaming: true, toolCalling: true, jsonMode: false },
    }));
    const { engine } = makeEngine({ models, config: { models: { "a-twin": { tier: "small", relativeCost: 1 }, "b-twin": { tier: "small", relativeCost: 1 } } } });
    for (const strategy of ["balanced", "cheapest", "quality_first"]) {
      const d = await engine.decide(req("hi"), { mode: "intelligent", strategy, decisionId: "rd_t" });
      expect(d.selectedModel).toBe("a-twin");
    }
  });

  it("fixed strategy returns the requested model only", async () => {
    const { engine } = makeEngine();
    const d = await engine.decide(req("hi", { requestedModel: "medium" }), { mode: "fixed", strategy: "fixed", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("medium");
    await expect(engine.decide(req("hi", { requestedModel: "off" }), { mode: "fixed", strategy: "fixed", decisionId: "rd_t" })).rejects.toBeInstanceOf(NoEligibleModelError);
  });

  it("raises NoEligibleModelError with all evaluations when nothing qualifies", async () => {
    const { engine } = makeEngine();
    try {
      await engine.decide(req("hi", { constraints: { excludedProviderIds: ["p1", "p2"] } }), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(NoEligibleModelError);
      expect((err as NoEligibleModelError).evaluations).toHaveLength(FIXTURE_MODELS.length);
    }
  });

  it("decision contains derived metadata only and measures its own latency", async () => {
    const { engine } = makeEngine();
    const d = await engine.decide(req("PrivateCodename: please explain recursion"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(JSON.stringify(d)).not.toContain("PrivateCodename");
    expect(d.decisionLatencyMs).toBeGreaterThanOrEqual(0);
    expect(d.candidateModels).toHaveLength(FIXTURE_MODELS.length);
  });
});
