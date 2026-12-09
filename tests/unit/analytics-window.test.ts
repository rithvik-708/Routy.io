import { describe, expect, it } from "vitest";
import { analyticsWindow, splitDistributions, TtlCache } from "../../src/analytics/window.js";
import { RoutyError } from "../../src/utils/errors.js";

const DAY = 86_400_000;

describe("analytics window (D-29)", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");

  it("defaults to the last 30 days", () => {
    const w = analyticsWindow({}, now);
    expect(Date.parse(w.until) - Date.parse(w.since)).toBe(30 * DAY);
  });

  it("accepts up to 90 days and rejects longer or inverted windows with a 400", () => {
    const until = new Date(now);
    expect(() => analyticsWindow({ since: new Date(now - 90 * DAY), until }, now)).not.toThrow();
    // "The last 90 days" without an `until`: the default minute of slack past now does not count.
    expect(() => analyticsWindow({ since: new Date(now - 90 * DAY) }, now)).not.toThrow();
    expect(() => analyticsWindow({ since: new Date(now - 90 * DAY - 1) }, now)).toThrow(/90 days/);
    const long = (() => {
      try {
        analyticsWindow({ since: new Date(now - 91 * DAY), until }, now);
      } catch (e) {
        return e;
      }
    })();
    expect(long).toBeInstanceOf(RoutyError);
    expect(long).toMatchObject({ status: 400, param: "since" });
    expect(() => analyticsWindow({ since: until, until: new Date(now - DAY) }, now)).toThrow(/before/);
  });
});

describe("TtlCache (D-29)", () => {
  it("reuses a value within the TTL, recomputes after it, shares concurrent misses, and does not keep failures", async () => {
    let t = 0;
    let calls = 0;
    const c = new TtlCache<number>(1_000, 10, () => t);
    const compute = async () => ++calls;
    const [a, b] = await Promise.all([c.get("k", compute), c.get("k", compute)]);
    expect([a, b, calls]).toEqual([1, 1, 1]);
    t += 999;
    expect(await c.get("k", compute)).toBe(1);
    t += 2;
    expect(await c.get("k", compute)).toBe(2);

    await expect(c.get("bad", async () => Promise.reject(new Error("db")))).rejects.toThrow("db");
    expect(await c.get("bad", async () => 7)).toBe(7);
  });

  it("is bounded in entries", async () => {
    const c = new TtlCache<number>(60_000, 2);
    let calls = 0;
    for (const k of ["a", "b", "c"]) await c.get(k, async () => ++calls);
    await c.get("a", async () => ++calls); // "a" was evicted: recomputed
    expect(calls).toBe(4);
  });
});

describe("splitDistributions (D-29)", () => {
  it("assigns each GROUPING SETS row to its column and ranks by count, then key (nulls last)", () => {
    const rows = [
      { m: "x", c: null, g_m: 0, g_c: 1, count: 2 },
      { m: "y", c: null, g_m: 0, g_c: 1, count: 5 },
      { m: null, c: null, g_m: 0, g_c: 1, count: 2 },
      { m: null, c: "coding", g_m: 1, g_c: 0, count: 7 },
    ];
    expect(splitDistributions(rows, ["m", "c"] as const)).toEqual({
      m: [
        { key: "y", count: 5 },
        { key: "x", count: 2 },
        { key: null, count: 2 },
      ],
      c: [{ key: "coding", count: 7 }],
    });
  });
});
