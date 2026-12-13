import { describe, expect, it } from "vitest";
import type { RoutingEngine } from "../../../src/core/routing/routing.engine.js";
import type { InMemoryRoutingStats } from "../../../src/core/routing/stats/routing-stats.js";
import { makeEngine, req, TOOLS } from "./helpers.js";

// R-49: a model with no history counted as 100% reliable, so it won near-ties against measured
// models and the session anchor changed from run to run as statistics filled in.

const evalOf = (d: { candidateModels: Array<{ modelId: string }> }, id: string) => d.candidateModels.find((c) => c.modelId === id) as any;
const decide = (engine: RoutingEngine, strategy = "balanced") =>
  engine.decide({ ...req("Implement the parser in src/parse.ts", { tools: TOOLS }), constraints: {} }, { mode: "intelligent", strategy, decisionId: "rd_t" });

/** `calls` agent turns of one model, the first `failures` of them provider failures; 4 s each. */
function feed(stats: InMemoryRoutingStats, modelId: string, calls: number, failures = 0) {
  for (let i = 0; i < calls; i++) {
    const ok = i >= failures;
    stats.observe({
      modelId,
      success: ok,
      providerFailure: !ok,
      latencyMs: 4_000,
      ttftMs: ok ? 1_000 : null,
      generationMs: 4_000,
      inputTokens: 1_000,
      outputTokens: ok ? 150 : null,
      timestamp: Date.now(),
      category: "code_generation",
      agentTurn: true,
    });
  }
}

const model = (id: string) => ({ id, providerId: "p1", providerModelId: id, capabilities: { streaming: true, toolCalling: true, jsonMode: false } });
// Same tier (same quality) for every model; the unobserved ones guess a faster latency, which
// R-39 raises to the measured median, so quality and latency estimates are equal.
const config = {
  models: {
    laguna: { tier: "medium" },
    lightning: { tier: "medium", fallbackLatencyMs: 1_000 },
    fresh: { tier: "medium", fallbackLatencyMs: 1_000 },
  },
};

describe("a model without history is not 100% reliable (R-49)", () => {
  it("does not win an anchor against a measured model with the same quality and latency estimate (report A)", async () => {
    const { engine, stats } = makeEngine({ models: [model("laguna"), model("lightning")], config });
    feed(stats, "laguna", 11, 1); // 91%, as in report A
    const d = await decide(engine);
    expect(d.selectedModel).toBe("laguna");
    const laguna = evalOf(d, "laguna");
    const lightning = evalOf(d, "lightning");
    expect(laguna).toMatchObject({ successRateSource: "observed" });
    expect(laguna.successRate).toBeCloseTo(10 / 11, 4);
    expect(lightning).toMatchObject({ successRateSource: "imputed", successRate: laguna.successRate });
    expect(lightning.estimatedLatencyMs).toBe(laguna.estimatedLatencyMs);
    expect(d.reasons.join(" ")).toContain("success rate with fewer than 5 recent calls taken toward the lowest measured eligible rate");
  });

  it("is imputed at the lowest measured eligible rate, not a mean that a below-average model loses to", async () => {
    const { engine, stats } = makeEngine({ models: [model("laguna"), model("lightning"), model("fresh")], config });
    feed(stats, "laguna", 10, 2); // 80%
    feed(stats, "lightning", 10, 0); // 100%
    const d = await decide(engine);
    expect(evalOf(d, "fresh")).toMatchObject({ successRateSource: "imputed", successRate: 0.8 });
  });

  it("blends a model's few calls toward the reference, reaching its own rate at minSamples", async () => {
    const { engine, stats } = makeEngine({ models: [model("laguna"), model("lightning")], config });
    feed(stats, "laguna", 10, 2); // 80%: the reference
    feed(stats, "lightning", 2, 0); // 2 of 5 samples, both successful
    let ev = evalOf(await decide(engine), "lightning");
    expect(ev.successRateSource).toBe("shrunk");
    expect(ev.successRate).toBeCloseTo((1 * 2 + 0.8 * 3) / 5, 4); // 0.88, not 1.0
    feed(stats, "lightning", 3, 0); // now 5 samples: its own rate
    ev = evalOf(await decide(engine), "lightning");
    expect(ev).toMatchObject({ successRateSource: "observed", successRate: 1 });
  });

  it("changes nothing when no eligible model has enough history", async () => {
    const { engine, stats } = makeEngine({ models: [model("laguna"), model("lightning")], config });
    feed(stats, "laguna", 2, 1);
    const d = await decide(engine);
    for (const id of ["laguna", "lightning"]) expect(evalOf(d, id).successRate).toBeUndefined();
  });

  it.each(["quality_first", "cheapest"])("%s ranks the measured model first on the same tie", async (strategy) => {
    const { engine, stats } = makeEngine({
      models: [model("laguna"), model("lightning")],
      config: { ...config, models: { laguna: { ...config.models.laguna, relativeCost: 1 }, lightning: { ...config.models.lightning, relativeCost: 1 } } },
    });
    feed(stats, "laguna", 11, 1);
    expect((await decide(engine, strategy)).selectedModel).toBe("laguna");
  });
});
