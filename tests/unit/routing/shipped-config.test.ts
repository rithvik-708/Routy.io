import { describe, expect, it } from "vitest";
import { loadModelsFile } from "../../../src/config/models.js";
import { loadRoutingConfigFile } from "../../../src/core/routing/routing.config.js";

describe("shipped routing configuration", () => {
  const models = loadModelsFile("config/models.json");
  const routing = loadRoutingConfigFile("config/routing.json");
  const ids = new Set(models.flatMap((m) => [m.id, ...m.aliases]));

  it("references only configured models", () => {
    for (const id of Object.keys(routing.models)) expect(ids.has(id)).toBe(true);
    expect(ids.has(routing.safeDefaultModel!)).toBe(true);
  });

  it("auto ids do not collide with real models", () => {
    for (const id of routing.autoModelIds) expect(ids.has(id)).toBe(false);
  });

  it("ships no admin cost ceiling (all NIM prices are unknown, so it would reject everything)", () => {
    expect(routing.policy.hardLimits.maxEstimatedCostUsd).toBeUndefined();
    expect(models.filter((m) => m.providerId === "nvidia-nim").every((m) => m.pricing === null)).toBe(true);
  });

  it("declares a tier-derived relative cost for every enabled unpriced model, so balanced has a cost signal (R-44)", () => {
    // Placeholders (small 1, medium 2, large 4), not prices: NIM publishes none. Replaces issue #6's
    // "no relative costs" rule, which left balanced a fixed route to the best-quality model.
    const TIER_COST: Record<string, number> = { small: 1, medium: 2, large: 4 };
    for (const m of models.filter((m) => m.enabled && m.pricing === null)) {
      const r = routing.models[m.id];
      expect(r?.relativeCost, m.id).toBeDefined();
      expect(r!.relativeCost).toBe(TIER_COST[r!.tier!]);
    }
    expect(routing.defaultStrategy).not.toBe("cheapest");
  });

  it("assigns every tier a configured score", () => {
    for (const m of Object.values(routing.models)) if (m.tier) expect(routing.quality.tierScores[m.tier]).toBeTypeOf("number");
  });
});
