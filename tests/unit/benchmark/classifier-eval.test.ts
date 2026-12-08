import { describe, expect, it } from "vitest";
import { evaluateClassifier } from "../../../benchmarks/classifier-eval.js";

// Issue #7 (R-07). Guards the dev split only: the holdout split is for evaluation, never a target.
describe("offline classifier evaluation (dev split)", () => {
  const rows = evaluateClassifier(["v1", "v2"], "dev", "config/routing.json");

  it("covers every dev task of both datasets with the benchmark's first request", () => {
    expect(rows).toHaveLength(20);
    expect(rows.every((r) => r.split === "dev")).toBe(true);
  });

  it("never labels a task with the retired generic coding category", () => {
    expect(rows.filter((r) => r.routyCategory === "coding")).toEqual([]);
  });

  it("keeps the dev category agreement reached for issue #7", () => {
    const agree = rows.filter((r) => r.categoryMatch).length;
    // The two remaining disagreements are v1 agent tasks the v1 author labels tool_orchestration
    // by convention, while Routy (and v2) label agent work by what it does.
    expect(agree).toBeGreaterThanOrEqual(18);
    expect(rows.filter((r) => !r.categoryMatch).map((r) => `${r.dataset}/${r.id}`)).toEqual(["v1/d10-agent-stats", "v1/d11-agent-config"]);
  });

  it("does not put most tasks in high or very_high", () => {
    const top = rows.filter((r) => r.routyComplexity === "high" || r.routyComplexity === "very_high").length;
    expect(top).toBeLessThanOrEqual(rows.length / 2);
    expect(new Set(rows.map((r) => r.routyComplexity)).size).toBeGreaterThanOrEqual(3);
  });
});
