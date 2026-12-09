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

  it("stays exact for large prompt sizes (centred fit)", () => {
    const pts = Array.from({ length: 500 }, (_, i) => {
      const x = 400_000 + i * 1_001; // 400k..900k tokens
      return [x, 1_000 + 0.01 * x] as const;
    });
    const fit = ttftRegression(pts)!;
    expect(fit.perInputTokenMs).toBeCloseTo(0.01, 6);
    expect(fit.interceptMs).toBeCloseTo(1_000, 0);
  });

  it("refits through the origin instead of clamping a negative intercept", () => {
    // y = 0.05 x - 400 over 10k..30k: clamping a=0 with b=0.05 would add 400 ms everywhere.
    const fit = ttftRegression([[10_000, 100], [20_000, 600], [30_000, 1_100]])!;
    expect(fit.interceptMs).toBe(0);
    expect(fit.perInputTokenMs).toBeCloseTo((10_000 * 100 + 20_000 * 600 + 30_000 * 1_100) / (10_000 ** 2 + 20_000 ** 2 + 30_000 ** 2), 9);
  });

  it("needs a spread of prompt sizes, and never extrapolates past the largest one seen", () => {
    expect(ttftRegression([[1_000, 520], [1_100, 522], [1_200, 524]])).toBeNull(); // all ~1k tokens
    const stats = statsWithPrefill(); // fitted on 200..100k tokens
    const at100k = estimateLatency({ modelId: "m", expectedOutputTokens: 300, inputTokens: 100_000, stats, minSamples: 5, health: "healthy", cfg });
    const at1m = estimateLatency({ modelId: "m", expectedOutputTokens: 300, inputTokens: 1_000_000, stats, minSamples: 5, health: "healthy", cfg });
    expect(at1m.expectedMs).toBe(at100k.expectedMs);
  });

  it("reports the input term after the health penalty, like the total", () => {
    const stats = statsWithPrefill();
    const e = estimateLatency({ modelId: "m", expectedOutputTokens: 300, inputTokens: 100_000, stats, minSamples: 5, health: "degraded", cfg });
    expect(e.inputTermMs).toBe(Math.round(2_000 * e.healthPenaltyFactor));
  });

  it("compares candidates on one formula: no prompt-size term unless every model with history has a fit", async () => {
    const models = ["a", "b"].map((id) => ({ id, providerId: "p1", providerModelId: id, capabilities: { streaming: true, toolCalling: true, jsonMode: false } }));
    const { engine, stats } = makeEngine({ models, config: { models: {} } });
    const ok = (modelId: string, input: number, ttft: number) =>
      stats.observe({ modelId, success: true, providerFailure: false, latencyMs: ttft + 2_000, ttftMs: ttft, generationMs: null, inputTokens: input, outputTokens: 300, timestamp: Date.now() });
    for (const input of [200, 1_000, 5_000, 20_000, 50_000, 100_000]) ok("a", input, 500 + 0.02 * input);
    for (let i = 0; i < 6; i++) ok("b", 1_000, 800); // history, but all one size: no fit
    const d = await engine.decide(req("word ".repeat(20_000)), { mode: "intelligent", strategy: "balanced", decisionId: "rd_t2" });
    for (const id of ["a", "b"]) expect(d.candidateModels.find((c) => c.modelId === id)!.latencyInputTermMs).toBeUndefined();
  });
});

