import { describe, expect, it } from "vitest";
import { ProviderHealthTracker } from "../../../src/core/providers/health-tracker.js";
import type { InMemoryRoutingStats } from "../../../src/core/routing/stats/routing-stats.js";
import { makeEngine, req } from "./helpers.js";

const evalOf = (d: { candidateModels: Array<{ modelId: string }> }, id: string) => d.candidateModels.find((c) => c.modelId === id) as any;

function feed(stats: InMemoryRoutingStats, modelId: string, ok: number, failed: number, latencyMs = 1_000) {
  const base = { modelId, ttftMs: null, generationMs: null, outputTokens: null, timestamp: Date.now(), latencyMs };
  for (let i = 0; i < ok; i++) stats.observe({ ...base, success: true, providerFailure: false });
  for (let i = 0; i < failed; i++) stats.observe({ ...base, success: false, providerFailure: true });
}

const TWO = [
  { id: "strong", providerId: "p1", providerModelId: "s", capabilities: { streaming: true, toolCalling: true, jsonMode: false } },
  { id: "weak", providerId: "p2", providerModelId: "w", capabilities: { streaming: true, toolCalling: true, jsonMode: false } },
];
const TIERED = { models: { strong: { tier: "large", relativeCost: 1 }, weak: { tier: "small", relativeCost: 2 } } };

describe("reliability in routing scores (R-17)", () => {
  it.each(["balanced", "quality_first", "cheapest"])("%s never picks a model at 0%% recent success while a healthy one is eligible", async (strategy) => {
    const { engine, stats } = makeEngine({ models: TWO, config: TIERED });
    feed(stats, "strong", 0, 10);
    feed(stats, "weak", 10, 0);
    const d = await engine.decide(req("explain closures in javascript"), { mode: "intelligent", strategy, decisionId: "rd_t" });
    expect(d.selectedModel).toBe("weak");
    expect(evalOf(d, "strong").rejectionReasons).toEqual(["low_success_rate"]);
  });

  it.each(["balanced", "quality_first", "cheapest"])("%s ranks the failing model last even with the success-rate floor off", async (strategy) => {
    const { engine, stats } = makeEngine({ models: TWO, config: { ...TIERED, health: { minSuccessRate: 0 } } });
    feed(stats, "strong", 0, 10);
    feed(stats, "weak", 10, 0);
    const d = await engine.decide(req("explain closures in javascript"), { mode: "intelligent", strategy, decisionId: "rd_t" });
    expect(d.selectedModel).toBe("weak");
  });

  it("balanced: the issue's example (higher quality at 0% success) no longer wins on quality alone", async () => {
    const { engine, stats } = makeEngine({ models: TWO, config: { ...TIERED, health: { minSuccessRate: 0 } } });
    feed(stats, "strong", 0, 10);
    feed(stats, "weak", 10, 0);
    const d = await engine.decide(req("explain closures in javascript"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    const strong = d.ranking.indexOf("strong");
    expect(strong).toBe(1);
  });

  it("keeps models under the floor when nothing else is eligible", async () => {
    // No relative costs: balanced would weigh them too (R-44), and this is about reliability alone.
    const { engine, stats } = makeEngine({ models: TWO, config: { models: { strong: { tier: "large" }, weak: { tier: "small" } } } });
    feed(stats, "strong", 1, 9);
    feed(stats, "weak", 2, 8);
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("weak"); // 20% beats 10% once both are kept
    expect(d.reasons.join(" ")).toContain("below the success-rate floor");
  });

  it("counts provider timeouts as latency samples", () => {
    const { stats } = makeEngine();
    const base = { modelId: "m", ttftMs: null, generationMs: null, outputTokens: null, timestamp: Date.now() };
    for (let i = 0; i < 5; i++) stats.observe({ ...base, success: true, providerFailure: false, latencyMs: 1_000 });
    for (let i = 0; i < 5; i++) stats.observe({ ...base, success: false, providerFailure: true, timedOut: true, latencyMs: 60_000 });
    stats.observe({ ...base, success: false, providerFailure: true, latencyMs: 5 }); // a fast 503 is not a latency sample
    const m = stats.snapshot().models.get("m")!;
    expect(m.latencyP95Ms).toBeGreaterThan(50_000);
    expect(m.latencyAvgMs).toBeCloseTo(30_500);
  });

  it("marks a model failing every other request down (windowed failure rate)", () => {
    const h = new ProviderHealthTracker();
    for (let i = 0; i < 3; i++) {
      h.recordSuccess("m");
      h.recordFailure("m", "unavailable");
    }
    expect(h.get("m")).toMatchObject({ status: "down", consecutiveFailures: 1, recentFailureRate: 0.5 });
    // A success while the window is still at the limit leaves it degraded, not healthy.
    const d = new ProviderHealthTracker();
    for (const ok of [false, false, true, false, true, false, true]) ok ? d.recordSuccess("m") : d.recordFailure("m", "unavailable");
    expect(d.get("m")).toMatchObject({ status: "degraded", recentFailureRate: 4 / 7 });
  });
});
