import { describe, expect, it } from "vitest";
import { pino } from "pino";
import { warnIfBalancedHasNoCostSignal } from "../../../src/app.js";
import { loadModelsFile } from "../../../src/config/models.js";
import { ModelRegistry } from "../../../src/core/models/model-registry.js";
import type { ModelConfigInput } from "../../../src/core/models/model.types.js";
import { ProviderHealthTracker } from "../../../src/core/providers/health-tracker.js";
import { DisabledResearchPredictor } from "../../../src/core/routing/prediction/research-model.adapter.js";
import { loadQualityScoresFile, QualityStore } from "../../../src/core/routing/quality/quality-store.js";
import { loadRoutingConfigFile, parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { RoutingEngine } from "../../../src/core/routing/routing.engine.js";
import { InMemoryRoutingStats } from "../../../src/core/routing/stats/routing-stats.js";
import { FIXTURE_MODELS, makeEngine, req } from "./helpers.js";

const evalOf = (d: { candidateModels: Array<{ modelId: string }> }, id: string) => d.candidateModels.find((c) => c.modelId === id) as any;

const unpriced = FIXTURE_MODELS.map((m) => ({ ...m, pricing: null }));
const decide = (engine: RoutingEngine, content: Parameters<typeof req>[0], extra: Parameters<typeof req>[1] = {}) =>
  engine.decide(req(content, extra), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });

describe("balanced cost basis without prices (R-44)", () => {
  const RELATIVE = {
    small: { tier: "small", fallbackLatencyMs: 2_000, relativeCost: 1 },
    medium: { tier: "medium", fallbackLatencyMs: 5_000, relativeCost: 2 },
    large: { tier: "large", fallbackLatencyMs: 15_000, relativeCost: 4 },
    unpriced: { tier: "medium", fallbackLatencyMs: 6_000 },
  };

  it("uses the declared relative cost as the cost term, and says so", async () => {
    const { engine } = makeEngine({ models: unpriced, config: { models: RELATIVE } });
    const d = await decide(engine, "hi");
    expect(d.reasons.join(" ")).toContain("operator-declared relative cost");
    expect(evalOf(d, "small").components).toMatchObject({ costNorm: 0, costTerm: 0 });
    expect(evalOf(d, "large").components).toMatchObject({ costNorm: 1 });
    expect(evalOf(d, "large").components.costTerm).toBeGreaterThan(0);
    expect(evalOf(d, "medium").components.costNorm).toBeCloseTo(1 / 3, 2);
  });

  it("gives a model without a declared relative cost the neutral midpoint plus the unknown-cost penalty", async () => {
    const { engine } = makeEngine({ models: unpriced, config: { models: RELATIVE } });
    const c = evalOf(await decide(engine, "hi"), "unpriced").components;
    expect(c.costNorm).toBeNull();
    expect(c.costTerm).toBeCloseTo(0.15);
    expect(c.unknownCostPenalty).toBeGreaterThan(0);
  });

  it("never mixes bases: verified prices win over declared relative costs", async () => {
    // Fixture prices: small < medium < large. Relative costs say the opposite.
    const inverted = { ...RELATIVE, small: { ...RELATIVE.small, relativeCost: 9 }, large: { ...RELATIVE.large, relativeCost: 1 } };
    const { engine } = makeEngine({ config: { models: inverted } });
    const d = await decide(engine, "hi");
    expect(d.reasons.join(" ")).not.toContain("relative cost");
    expect(evalOf(d, "small").components.costNorm).toBe(0);
    expect(evalOf(d, "large").components.costNorm).toBe(1);
  });

  it("with relative costs, simple requests move to the cheaper model and hard ones keep the stronger one", async () => {
    const quality = { version: "1", models: { small: { overall: { passed: 40, total: 50 }, categories: {} }, medium: { overall: { passed: 46, total: 50 }, categories: {} } } } as never;
    const two = unpriced.filter((m) => m.id === "small" || m.id === "medium");
    // Equal latencies: only quality and the cost term differ.
    const same = { small: { tier: "small", fallbackLatencyMs: 5_000 }, medium: { tier: "medium", fallbackLatencyMs: 5_000 } };
    const withCost = makeEngine({ models: two, quality, config: { models: { small: { ...same.small, relativeCost: 1 }, medium: { ...same.medium, relativeCost: 2 } } } }).engine;
    const withoutCost = makeEngine({ models: two, quality, config: { models: same } }).engine;
    const simple = "What is the capital of Australia? Answer in one word";
    const hard = "Implement a concurrent, distributed job scheduler with retries in TypeScript. Steps:\n1. design\n2. implement\n3. test";
    expect((await decide(withoutCost, simple)).selectedModel).toBe("medium");
    expect((await decide(withCost, simple)).selectedModel).toBe("small");
    expect((await decide(withCost, hard)).selectedModel).toBe("medium");
  });
});

describe("shipped configuration (R-44)", () => {
  const models = new ModelRegistry(loadModelsFile("config/models.json"), (p) => p === "nvidia-nim");
  const cfg = loadRoutingConfigFile("config/routing.json");
  const engine = new RoutingEngine({
    config: cfg,
    models,
    providerHealth: new ProviderHealthTracker(),
    modelHealth: new ProviderHealthTracker(),
    stats: new InMemoryRoutingStats(),
    quality: new QualityStore(loadQualityScoresFile("config/quality-scores.json"), cfg.quality, cfg.models),
    predictor: new DisabledResearchPredictor(),
    isProviderAvailable: (p) => p === "nvidia-nim",
  });

  it("balanced is no longer a fixed route: a one-word answer and a hard task go to different models", async () => {
    const simple = await decide(engine, "What is the capital of Australia? Answer in one word");
    const hard = await decide(engine, "Implement a concurrent, distributed job scheduler with retries and backoff in TypeScript. Steps:\n1. design\n2. implement\n3. test");
    expect(simple.reasons.join(" ")).toContain("operator-declared relative cost");
    expect(simple.selectedModel).not.toBe(hard.selectedModel);
  });

  it("cheapest ranks by the shipped relative costs instead of refusing", async () => {
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "cheapest", decisionId: "rd_t" });
    expect(d.strategy).toContain("cheapest:relative_cost");
    expect(["nim-laguna-xs", "nim-nemotron-lightning"]).toContain(d.selectedModel);
  });
});

describe("startup warning when balanced has no cost signal (R-44)", () => {
  const capture = () => {
    const warnings: string[] = [];
    const logger = pino({ level: "warn" }, { write: (line: string) => void warnings.push(JSON.parse(line).msg) });
    return { logger, warnings };
  };
  const registry = (models: ModelConfigInput[] = unpriced) => new ModelRegistry(models, () => true);

  it("warns when no enabled model has a price or a declared relative cost", () => {
    const { logger, warnings } = capture();
    warnIfBalancedHasNoCostSignal(parseRoutingConfig({}), registry(), logger);
    expect(warnings.join(" ")).toContain("balanced routing has no cost signal");
  });

  it("is quiet with a declared relative cost, with verified prices, or when balanced cannot be used", () => {
    for (const [cfg, models] of [
      [parseRoutingConfig({ models: { small: { relativeCost: 1 } } }), unpriced],
      [parseRoutingConfig({}), FIXTURE_MODELS],
      [parseRoutingConfig({ defaultStrategy: "quality_first", policy: { allowedStrategies: ["quality_first"] } }), unpriced],
      [parseRoutingConfig({ enabled: false }), unpriced],
    ] as const) {
      const { logger, warnings } = capture();
      warnIfBalancedHasNoCostSignal(cfg, registry([...models] as ModelConfigInput[]), logger);
      expect(warnings).toEqual([]);
    }
  });
});
