import { describe, expect, it } from "vitest";
import { InMemoryRoutingStats, type StatsObservation } from "../../../src/core/routing/stats/routing-stats.js";

const obs = (latencyMs: number): StatsObservation => ({
  modelId: "m", success: true, providerFailure: false, latencyMs, ttftMs: null, generationMs: null, outputTokens: null, timestamp: Date.now(),
});

describe("in-memory stats snapshot rebuilds are rate-limited (R-36)", () => {
  it("serves the previous snapshot within the interval, rebuilds after it", () => {
    let now = 1_000;
    const s = new InMemoryRoutingStats(500, 24, { minRebuildMs: 1_000, now: () => now });
    s.observe(obs(100));
    const first = s.snapshot();
    expect(first.models.get("m")?.sampleCount).toBe(1);
    s.observe(obs(200));
    now += 500;
    expect(s.snapshot()).toBe(first); // within 1 s: no rebuild
    now += 600;
    const second = s.snapshot();
    expect(second).not.toBe(first);
    expect(second.models.get("m")?.sampleCount).toBe(2);
  });

  it("does not rebuild when nothing changed, and rebuilds at once with interval 0", () => {
    let now = 0;
    const lazy = new InMemoryRoutingStats(500, 24, { minRebuildMs: 1_000, now: () => now });
    lazy.observe(obs(100));
    const a = lazy.snapshot();
    now += 10_000;
    expect(lazy.snapshot()).toBe(a);

    const eager = new InMemoryRoutingStats(500, 24, { minRebuildMs: 0, now: () => now });
    eager.observe(obs(100));
    eager.snapshot();
    eager.observe(obs(100));
    expect(eager.snapshot().models.get("m")?.sampleCount).toBe(2);
  });
});
