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

  it("declares no relative costs: cheapest is refused until real prices or operator-declared proxies exist (issue #6)", () => {
    expect(Object.values(routing.models).every((m) => m.relativeCost === undefined)).toBe(true);
    expect(routing.defaultStrategy).not.toBe("cheapest");
  });

  it("assigns every tier a configured score", () => {
    for (const m of Object.values(routing.models)) if (m.tier) expect(routing.quality.tierScores[m.tier]).toBeTypeOf("number");
  });
});
