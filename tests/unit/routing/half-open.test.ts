import { describe, expect, it } from "vitest";
import { ProviderHealthTracker } from "../../../src/core/providers/health-tracker.js";
import { cooldownFor } from "../../../src/core/routing/candidates/candidate-generator.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { StrategyUnavailableError } from "../../../src/core/routing/routing.engine.js";
import { makeEngine, req } from "./helpers.js";

const evalOf = (d: { candidateModels: Array<{ modelId: string }> }, id: string) => d.candidateModels.find((c) => c.modelId === id) as any;
const executing = { mode: "intelligent" as const, strategy: "balanced", decisionId: "rd_t", claimProbes: true };

describe("half-open recovery (R-24)", () => {
  it("lets only one request probe a recovering model; the probe's outcome resolves it", async () => {
    const { engine, modelHealth } = makeEngine({ config: { health: { cooldownMs: 0 } } });
    for (let i = 0; i < 3; i++) modelHealth.recordFailure("small", "unavailable");

    const first = await engine.decide(req("hi"), executing);
    expect(evalOf(first, "small").eligible).toBe(true);
    expect(first.probeClaims).toEqual(["small"]);
    expect(modelHealth.get("small")?.probeInFlight).toBe(true);

    const second = await engine.decide(req("hi"), executing);
    expect(evalOf(second, "small").rejectionReasons).toEqual(["model_down"]);
    expect(second.probeClaims).toBeUndefined();

    modelHealth.recordSuccess("small");
    expect(modelHealth.get("small")).toMatchObject({ status: "healthy", probeInFlight: false, trips: 0 });
  });

  it("never claims the probe for evaluations that execute nothing (explain, shadow)", async () => {
    const { engine, modelHealth } = makeEngine({ config: { health: { cooldownMs: 0 } } });
    for (let i = 0; i < 3; i++) modelHealth.recordFailure("small", "unavailable");
    const d = await engine.decide(req("hi"), { ...executing, claimProbes: false });
    expect(evalOf(d, "small").eligible).toBe(true);
    expect(d.probeClaims).toBeUndefined();
    expect(modelHealth.get("small")?.probeInFlight).toBe(false);
  });

  it("gives the claim back when the decision fails", async () => {
    const unpriced = [{ id: "a", providerId: "p1", providerModelId: "a", capabilities: { streaming: true, toolCalling: true, jsonMode: false } }];
    const { engine, modelHealth } = makeEngine({ models: unpriced, config: { models: {}, health: { cooldownMs: 0 } } });
    for (let i = 0; i < 3; i++) modelHealth.recordFailure("a", "unavailable");
    await expect(engine.decide(req("hi"), { ...executing, strategy: "cheapest" })).rejects.toBeInstanceOf(StrategyUnavailableError);
    expect(modelHealth.get("a")?.probeInFlight).toBe(false);
  });

  it("lapses an unresolved claim after the probe timeout", () => {
    let now = 1_000_000;
    const h = new ProviderHealthTracker(3, () => now);
    for (let i = 0; i < 3; i++) h.recordFailure("m", "timeout");
    expect(h.claimProbe("m", 60_000)).toBe(true);
    expect(h.claimProbe("m", 60_000)).toBe(false);
    now += 60_001;
    expect(h.claimProbe("m", 60_000)).toBe(true);
  });

  it("lengthens the cooldown after each failed probe, up to the maximum", () => {
    const h = new ProviderHealthTracker();
    for (let i = 0; i < 3; i++) h.recordFailure("m", "timeout");
    expect(h.get("m")?.trips).toBe(1);
    h.recordFailure("m", "timeout"); // a request already in flight, not a probe
    expect(h.get("m")?.trips).toBe(1);
    expect(h.claimProbe("m", 60_000)).toBe(true);
    h.recordFailure("m", "timeout");
    expect(h.get("m")?.trips).toBe(2);

    const cfg = parseRoutingConfig({ health: { cooldownMs: 30_000, maxCooldownMs: 100_000 } }).health;
    expect(cooldownFor(1, cfg)).toBe(30_000);
    expect(cooldownFor(2, cfg)).toBe(60_000);
    expect(cooldownFor(3, cfg)).toBe(100_000);
  });

  it("frees the probe after a failed one once the cooldown has passed, and excludes the model inside it", async () => {
    const { engine, modelHealth } = makeEngine({ config: { health: { cooldownMs: 0, maxCooldownMs: 0 } } });
    for (let i = 0; i < 3; i++) modelHealth.recordFailure("small", "unavailable");
    expect(modelHealth.claimProbe("small", 60_000)).toBe(true);
    modelHealth.recordFailure("small", "unavailable");
    // cooldown 0 doubled is still 0: half-open again at once, and the probe is free again.
    const d = await engine.decide(req("hi"), executing);
    expect(d.probeClaims).toEqual(["small"]);

    const slow = makeEngine({ config: { health: { cooldownMs: 60_000 } } });
    for (let i = 0; i < 3; i++) slow.modelHealth.recordFailure("small", "unavailable");
    const d2 = await slow.engine.decide(req("hi"), executing);
    expect(evalOf(d2, "small").rejectionReasons).toEqual(["model_down"]);
  });
});
