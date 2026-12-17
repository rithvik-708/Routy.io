import { describe, expect, it } from "vitest";
import { nextUtcMidnight, secondsToUtcMidnight, utcDay } from "../../src/cloud/day.js";
import { isAnalysed, limitState } from "../../src/cloud/limits.js";

// GW-5: limit-state boundaries (contract C10) and the UTC day.

describe("limitState", () => {
  it.each([
    // n, L, state: 0.8L, L, 10L and one past each
    [4_000, 5_000, "ok"],
    [4_001, 5_000, "warning"],
    [5_000, 5_000, "warning"],
    [5_001, 5_000, "exceeded"],
    [50_000, 5_000, "exceeded"],
    [50_001, 5_000, "blocked"],
    // L = 3 (C17 step 8): 0.8L = 2.4
    [1, 3, "ok"],
    [2, 3, "ok"],
    [3, 3, "warning"],
    [4, 3, "exceeded"],
    [30, 3, "exceeded"],
    [31, 3, "blocked"],
    // L = 1: there is no ok request
    [1, 1, "warning"],
    [2, 1, "exceeded"],
    [11, 1, "blocked"],
    [1_000_000_000, null, "ok"],
  ] as const)("n = %i, L = %s → %s", (n, limit, state) => {
    expect(limitState(n, limit)).toBe(state);
  });

  it("is exact at every multiple of 0.8", () => {
    for (let limit = 5; limit <= 5_000; limit += 5) expect([limitState((limit * 4) / 5, limit), limitState((limit * 4) / 5 + 1, limit)]).toEqual(["ok", "warning"]);
  });

  it("only ok and warning requests are analysed", () => {
    expect((["ok", "warning", "exceeded", "blocked"] as const).map(isAnalysed)).toEqual([true, true, false, false]);
  });
});

describe("the UTC day (C3)", () => {
  it("resets at 00:00 UTC", () => {
    const t = Date.parse("2026-12-17T23:59:59.500Z");
    expect(utcDay(t)).toBe("2026-12-17");
    expect(secondsToUtcMidnight(t)).toBe(1);
    expect(new Date(nextUtcMidnight(t)).toISOString()).toBe("2026-12-18T00:00:00.000Z");
    expect(secondsToUtcMidnight(Date.parse("2026-12-18T00:00:00Z"))).toBe(86_400);
  });
});
