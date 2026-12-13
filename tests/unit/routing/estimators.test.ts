import { describe, expect, it } from "vitest";
import { estimateLatency } from "../../../src/core/routing/latency/latency-estimator.js";
import { estimateCandidateCost, estimateOutputLength } from "../../../src/core/routing/pricing/candidate-cost-estimator.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { EMPTY_STATS, InMemoryRoutingStats, type StatsObservation } from "../../../src/core/routing/stats/routing-stats.js";
import { price } from "./helpers.js";

const cfg = parseRoutingConfig({ models: { fast: { fallbackLatencyMs: 1234 } } });
const obs = (o: Partial<StatsObservation>): StatsObservation => ({
  modelId: "m",
  success: true,
  providerFailure: false,
  latencyMs: 1000,
  ttftMs: 200,
  generationMs: 900,
  outputTokens: 80,
  timestamp: Date.now(),
  ...o,
});

describe("output length and cost estimation", () => {
  it("uses the heuristic table scaled by complexity, with bounds, when there is no history", () => {
    const e = estimateOutputLength({ modelId: "m", category: "code_generation", complexity: "high", stats: EMPTY_STATS, minSamples: 5, cfg: cfg.outputLength });
    expect(e).toMatchObject({ expectedTokens: Math.round(900 * 1.6), source: "heuristic", confidence: 0.3 });
    expect(e.lowerBound).toBeLessThan(e.expectedTokens);
    expect(e.upperBound).toBeGreaterThan(e.expectedTokens);
  });

  it("caps every estimate at max_tokens", () => {
    const e = estimateOutputLength({ modelId: "m", category: "code_generation", complexity: "very_high", maxTokens: 100, stats: EMPTY_STATS, minSamples: 5, cfg: cfg.outputLength });
    expect(e.expectedTokens).toBe(100);
    expect(e.upperBound).toBe(100);
  });

  it("switches to historical observations once enough samples exist", () => {
    const stats = new InMemoryRoutingStats();
    for (const t of [100, 200, 300, 400, 500]) stats.observe(obs({ category: "simple_qa", outputTokens: t }));
    const e = estimateOutputLength({ modelId: "m", category: "simple_qa", complexity: "low", stats: stats.snapshot(), minSamples: 5, cfg: cfg.outputLength });
    expect(e).toMatchObject({ source: "historical", expectedTokens: 300 });
  });

  it("computes cost with the spec formula and never invents a price", () => {
    const out = { expectedTokens: 500, lowerBound: 100, upperBound: 1500, confidence: 0.3, source: "heuristic" as const };
    const c = estimateCandidateCost(2_000, out, price(1, 2));
    expect(c.known).toBe(true);
    expect(c.expectedUsd).toBeCloseTo((2000 / 1e6) * 1 + (500 / 1e6) * 2, 12);
    expect(c.lowerUsd).toBeLessThan(c.expectedUsd!);
    expect(c.upperUsd).toBeGreaterThan(c.expectedUsd!);
    const unknown = estimateCandidateCost(2_000, out, null);
    expect(unknown).toEqual({ known: false });
  });
});

describe("latency estimation", () => {
  it("uses configured fallbacks (and says so) without enough history", () => {
    const e = estimateLatency({ modelId: "fast", expectedOutputTokens: 100, stats: EMPTY_STATS, minSamples: 5, health: "healthy", cfg });
    expect(e).toMatchObject({ expectedMs: 1234, source: "config_fallback", sampleCount: 0 });
    expect(estimateLatency({ modelId: "other", expectedOutputTokens: 100, stats: EMPTY_STATS, minSamples: 5, health: "healthy", cfg }).expectedMs).toBe(8000);
  });

  it("uses TTFT + tokens / decode throughput from history", () => {
    const stats = new InMemoryRoutingStats();
    // 80 tokens in (1000 - 200) ms = 100 tokens/s; ttft 200
    for (let i = 0; i < 5; i++) stats.observe(obs({}));
    const e = estimateLatency({ modelId: "m", expectedOutputTokens: 300, stats: stats.snapshot(), minSamples: 5, health: "healthy", cfg });
    expect(e).toMatchObject({ source: "historical", expectedMs: 200 + 3000, sampleCount: 5 });
  });

  it("falls back to historical median latency without throughput data, and applies health penalties", () => {
    const stats = new InMemoryRoutingStats();
    for (let i = 0; i < 5; i++) stats.observe(obs({ ttftMs: null, latencyMs: 2000 }));
    const healthy = estimateLatency({ modelId: "m", expectedOutputTokens: 300, stats: stats.snapshot(), minSamples: 5, health: "healthy", cfg });
    expect(healthy).toMatchObject({ source: "historical_p50", expectedMs: 2000 });
    const degraded = estimateLatency({ modelId: "m", expectedOutputTokens: 300, stats: stats.snapshot(), minSamples: 5, health: "degraded", cfg });
    expect(degraded.expectedMs).toBe(2500);
    expect(degraded.healthPenaltyFactor).toBe(1.25);
  });
});

describe("in-memory routing stats", () => {
  it("aggregates success rate and percentiles, ignoring client errors", () => {
    const s = new InMemoryRoutingStats();
    for (const l of [100, 200, 300, 400]) s.observe(obs({ latencyMs: l, ttftMs: null }));
    s.observe(obs({ success: false, providerFailure: true }));
    s.observe(obs({ success: false, providerFailure: false })); // e.g. invalid request: says nothing about the model
    const m = s.snapshot().models.get("m")!;
    expect(m.sampleCount).toBe(5);
    expect(m.successRate).toBeCloseTo(0.8);
    expect(m.latencyP50Ms).toBe(250);
    expect(m.latencyAvgMs).toBe(250);
  });

  it("keeps a bounded rolling window", () => {
    const s = new InMemoryRoutingStats(3);
    for (let i = 0; i < 10; i++) s.observe(obs({ latencyMs: i * 100 }));
    expect(s.snapshot().models.get("m")!.sampleCount).toBe(3);
    expect(s.snapshot().models.get("m")!.latencyP50Ms).toBe(800);
  });

  it("drops observations outside the time window", () => {
    const s = new InMemoryRoutingStats(100, 1);
    s.observe(obs({ timestamp: Date.now() - 2 * 3_600_000 }));
    expect(s.snapshot().models.size).toBe(0);
  });
});

describe("output length from the session's own turns (R-27)", () => {
  const base = { modelId: "m", category: "coding" as const, complexity: "medium" as const, minSamples: 5, cfg: parseRoutingConfig({}).outputLength };

  it("uses the session average once it has enough turns, ahead of model history and the category default", () => {
    const stats = new InMemoryRoutingStats();
    for (let i = 0; i < 10; i++) stats.observe({ modelId: "m", category: "coding", success: true, providerFailure: false, latencyMs: 1, ttftMs: null, generationMs: null, outputTokens: 2_000, timestamp: Date.now() });
    const est = estimateOutputLength({ ...base, stats: stats.snapshot(), session: { avgOutputTokens: 120, samples: 3, minTurns: 3 } });
    expect(est).toMatchObject({ expectedTokens: 120, source: "session" });
    expect(estimateOutputLength({ ...base, stats: stats.snapshot(), session: { avgOutputTokens: 120, samples: 2, minTurns: 3 } }).source).toBe("historical");
  });

  it("is capped by max_tokens and can be disabled", () => {
    const stats = new InMemoryRoutingStats().snapshot();
    expect(estimateOutputLength({ ...base, stats, maxTokens: 50, session: { avgOutputTokens: 900, samples: 5, minTurns: 3 } }).expectedTokens).toBe(50);
    expect(estimateOutputLength({ ...base, stats, session: { avgOutputTokens: 900, samples: 5, minTurns: 0 } }).source).toBe("heuristic");
  });
});
