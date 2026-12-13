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

  it("rebuilds when the clock went backwards instead of freezing the snapshot", () => {
    let now = 100_000;
    const s = new InMemoryRoutingStats(500, 24, { minRebuildMs: 1_000, now: () => now });
    s.observe(obs(100));
    const first = s.snapshot();
    now -= 600_000; // NTP step back 10 minutes
    s.observe(obs(200));
    expect(s.snapshot()).not.toBe(first);
  });

  it("rebuilds an unchanged snapshot after a minute, so old observations leave the window", () => {
    let now = Date.now();
    const s = new InMemoryRoutingStats(500, 1, { minRebuildMs: 1_000, now: () => now });
    s.observe(obs(100));
    expect(s.snapshot().models.get("m")?.sampleCount).toBe(1);
    now += 2 * 3_600_000; // no traffic for longer than the 1 h window
    expect(s.snapshot().models.get("m")).toBeUndefined();
  });
});
