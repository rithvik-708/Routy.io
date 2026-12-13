import { describe, expect, it } from "vitest";
import { InMemoryRoutingStats, type StatsObservation } from "../../../src/core/routing/stats/routing-stats.js";

const H = 3_600_000;
const obs = (over: Partial<StatsObservation>): StatsObservation => ({
  modelId: "m", category: "coding", success: true, providerFailure: false, latencyMs: 1_000, ttftMs: null, generationMs: null, outputTokens: 400, timestamp: Date.now(), ...over,
});

describe("recent and long stats windows (D-25)", () => {
  it("success rate and latency use only the recent window; output priors and cut-offs the long one", () => {
    const s = new InMemoryRoutingStats(500, 168, { recentWindowHours: 6 });
    // An outage 10 hours ago: outside the 6 h recent window.
    for (let i = 0; i < 5; i++) s.observe(obs({ success: false, providerFailure: true, latencyMs: 60_000, timestamp: Date.now() - 10 * H }));
    for (let i = 0; i < 5; i++) s.observe(obs({ success: true, outputTokens: 900, agentTurn: true, truncated: true, timestamp: Date.now() - 10 * H }));
    for (let i = 0; i < 5; i++) s.observe(obs({ latencyMs: 2_000 }));
    const snap = s.snapshot();
    const m = snap.models.get("m")!;
    expect(m.sampleCount).toBe(5);
    expect(m.successRate).toBe(1);
    expect(m.latencyP50Ms).toBe(2_000);
    // The older successful turns still inform the long-window priors.
    expect(snap.outputTokens.get("m|coding")!.sampleCount).toBe(10);
    expect(m.truncation).toMatchObject({ sampleCount: 5, truncatedCount: 5 });
    expect(snap).toMatchObject({ windowHours: 168, recentWindowHours: 6 });
  });

  it("a recent failure moves the success rate at once", () => {
    const s = new InMemoryRoutingStats(500, 168, { recentWindowHours: 6 });
    for (let i = 0; i < 4; i++) s.observe(obs({}));
    expect(s.snapshot().models.get("m")!.successRate).toBe(1);
    s.observe(obs({ success: false, providerFailure: true }));
    expect(s.snapshot().models.get("m")!.successRate).toBe(0.8);
  });

  it("a model with too few recent calls keeps its success rate and latency from the long window", () => {
    const s = new InMemoryRoutingStats(500, 168, { recentWindowHours: 6, minSamples: 5 });
    // 3 calls in the last 6 h, all failed; 40 failures over the week before.
    for (let i = 0; i < 40; i++) s.observe(obs({ success: false, providerFailure: true, latencyMs: 30_000, timestamp: Date.now() - 50 * H }));
    for (let i = 0; i < 3; i++) s.observe(obs({ success: false, providerFailure: true, latencyMs: 30_000 }));
    const m = s.snapshot().models.get("m")!;
    expect(m.sampleCount).toBe(43);
    expect(m.successRate).toBe(0);
  });
});

