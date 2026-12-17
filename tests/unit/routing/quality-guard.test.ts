import { describe, expect, it } from "vitest";
import { applyQualityGuard } from "../../../src/core/routing/quality/quality-guard.js";
import type { CandidateEvaluation, StrategySelection } from "../../../src/core/routing/routing.types.js";

// GW-9: S may replace the named model R only if quality(S) >= quality(R) - maxQualityDrop and cost(S) < cost(R).

const ev = (modelId: string, qualityScore?: number, estimatedCostUsd?: number): CandidateEvaluation =>
  ({ modelId, providerId: "p", eligible: true, rejectionReasons: [], ...(qualityScore !== undefined ? { qualityScore } : {}), ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}) }) as CandidateEvaluation;
const selection = (...ids: string[]): StrategySelection => ({ ranking: ids.map((modelId) => ({ modelId })), reasons: [], effectiveStrategy: "balanced", confidence: 1 });
const order = (ids: string[], evaluations: CandidateEvaluation[], maxQualityDrop = 0, requireMeasured = false) => applyQualityGuard(selection(...ids), evaluations, { modelId: "R", maxQualityDrop, requireMeasured }).ranking.map((r) => r.modelId);

describe("applyQualityGuard", () => {
  const R = ev("R", 0.7, 1);

  it.each([
    ["better and cheaper", ev("S", 0.8, 0.5), 0, ["S", "R"]],
    ["equal quality, cheaper", ev("S", 0.7, 0.99), 0, ["S", "R"]],
    ["slightly worse", ev("S", 0.699, 0.1), 0, ["R"]],
    ["worse within the allowed drop", ev("S", 0.6, 0.1), 0.1, ["S", "R"]],
    ["worse than the allowed drop", ev("S", 0.599, 0.1), 0.1, ["R"]],
    ["same cost", ev("S", 0.9, 1), 0, ["R"]],
    ["dearer", ev("S", 0.9, 2), 0, ["R"]],
    ["unknown quality", ev("S", undefined, 0.1), 0, ["R"]],
    ["unknown cost", ev("S", 0.9), 0, ["R"]],
  ])("%s", (_name, s, drop, expected) => {
    expect(order(["S", "R"], [s, structuredClone(R)], drop)).toEqual(expected);
  });

  it("requireMeasured: a quality taken from a tier label, on either side, is not enough", () => {
    const of = (e: CandidateEvaluation, qualitySource: CandidateEvaluation["qualitySource"]) => ({ ...e, qualitySource }) as CandidateEvaluation;
    const s = ev("S", 0.8, 0.5);
    const cases = [
      ["tier_heuristic", "tier_heuristic", ["R"]],
      ["benchmark_dev_overall", "tier_heuristic", ["R"]],
      ["tier_heuristic", "benchmark_dev_overall", ["R"]],
      ["benchmark_dev_overall", "live_category", ["S", "R"]],
      [undefined, "benchmark_dev_overall", ["R"]],
    ] as const;
    for (const [a, b, expected] of cases) expect(order(["S", "R"], [of(s, a), of(R, b)], 0, true), `${a} / ${b}`).toEqual(expected);
  });

  it("serves the named model when nothing is known about it", () => {
    for (const named of [ev("R", undefined, 1), ev("R", 0.7), ev("R")]) expect(order(["S", "R"], [ev("S", 0.9, 0.1), named])).toEqual(["R"]);
  });

  it("the strategy's choice decides: when it fails, the named model leads, not the next that passes", () => {
    const evaluations = [ev("weak", 0.5, 0.1), ev("ok", 0.8, 0.5), structuredClone(R)];
    expect(order(["weak", "ok", "R"], evaluations)).toEqual(["R", "ok"]); // ok stays for a session already on it
    expect(evaluations[0]).toMatchObject({ eligible: false, rejectionReasons: ["quality_guard"] });
    expect(evaluations[1]).toMatchObject({ eligible: true, rejectionReasons: [] });
  });

  it("the strategy choosing the named model serves it", () => {
    expect(order(["R", "S"], [structuredClone(R), ev("S", 0.8, 0.5)])).toEqual(["R", "S"]);
  });

  it("a named model that can't be ranked: replaced only by one that passes, else nothing is left", () => {
    // Down, but evaluated: its estimates are known.
    expect(order(["S"], [ev("S", 0.8, 0.5), structuredClone(R)])).toEqual(["S"]);
    expect(order(["S"], [ev("S", 0.5, 0.5), structuredClone(R)])).toEqual([]);
    // Not evaluated at all (too small a context window).
    expect(order(["S"], [ev("S", 0.8, 0.5)])).toEqual([]);
  });
});
