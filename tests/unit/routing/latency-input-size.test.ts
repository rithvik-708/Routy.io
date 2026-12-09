import { describe, expect, it } from "vitest";
import { estimateLatency } from "../../../src/core/routing/latency/latency-estimator.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { InMemoryRoutingStats, ttftRegression } from "../../../src/core/routing/stats/routing-stats.js";
import { makeEngine, req } from "./helpers.js";

const cfg = parseRoutingConfig({});

function statsWithPrefill() {
  const s = new InMemoryRoutingStats();
  // TTFT = 500 ms + 0.02 ms per prompt token; 2000 ms total for 300 output tokens after TTFT.
  for (const input of [200, 1_000, 5_000, 20_000, 50_000, 100_000]) {
    const ttft = 500 + 0.02 * input;
    s.observe({ modelId: "m", success: true, providerFailure: false, latencyMs: ttft + 2_000, ttftMs: ttft, generationMs: null, inputTokens: input, outputTokens: 300, timestamp: Date.now() });
  }
  return s.snapshot();
}

describe("latency estimate and prompt size (R-26)", () => {
  it("fits TTFT on input tokens", () => {
    const fit = ttftRegression([[0, 500], [1_000, 520], [2_000, 540]])!;
    expect(fit.interceptMs).toBeCloseTo(500);
    expect(fit.perInputTokenMs).toBeCloseTo(0.02);
    expect(ttftRegression([[1, 1], [2, 2]])).toBeNull(); // too few points
    expect(ttftRegression([[5, 1], [5, 2], [5, 3]])).toBeNull(); // no input variance
    expect(ttftRegression([[0, 900], [1_000, 600], [2_000, 300]])).toBeNull(); // slope not positive
  });

  it("estimates differ for small and large prompts", () => {
    const stats = statsWithPrefill();
    const small = estimateLatency({ modelId: "m", expectedOutputTokens: 300, inputTokens: 300, stats, minSamples: 5, health: "healthy", cfg });
    const large = estimateLatency({ modelId: "m", expectedOutputTokens: 300, inputTokens: 100_000, stats, minSamples: 5, health: "healthy", cfg });
    expect(large.expectedMs - small.expectedMs).toBeCloseTo(0.02 * (100_000 - 300), -1);
    expect(small.inputTermMs).toBe(6);
    expect(large.inputTermMs).toBe(2_000);
    // Without the request's size the median is used, as before.
    expect(estimateLatency({ modelId: "m", expectedOutputTokens: 300, stats, minSamples: 5, health: "healthy", cfg }).inputTermMs).toBeUndefined();
  });

  it("explain shows the input-size term on each candidate", async () => {
    const models = [{ id: "m", providerId: "p1", providerModelId: "m", capabilities: { streaming: true, toolCalling: true, jsonMode: false } }];
    const { engine, stats } = makeEngine({ models, config: { models: {} } });
    for (const input of [200, 1_000, 5_000, 20_000, 50_000, 100_000]) {
      const ttft = 500 + 0.02 * input;
      stats.observe({ modelId: "m", success: true, providerFailure: false, latencyMs: ttft + 2_000, ttftMs: ttft, generationMs: null, inputTokens: input, outputTokens: 300, timestamp: Date.now() });
    }
    const d = await engine.decide(req("word ".repeat(20_000)), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });
    const ev = d.candidateModels.find((c) => c.modelId === "m")!;
    expect(ev.latencyInputTermMs).toBeGreaterThan(0);
  });
});
