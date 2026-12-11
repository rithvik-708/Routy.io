import { describe, expect, it } from "vitest";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { SessionRoutingContext } from "../../../src/core/routing/session/session-context.js";
import { applySessionAffinity, strategyAdvantage, type AffinityInput } from "../../../src/core/routing/session/session-affinity.js";
import type { AnalyzedRoutingRequest, CandidateEvaluation, ModelCandidate, RankedCandidate } from "../../../src/core/routing/routing.types.js";
import { makeEngine, req, TOOLS } from "./helpers.js";

const cfg = parseRoutingConfig({}).session;

function ctx(over: Partial<SessionRoutingContext> = {}): SessionRoutingContext {
  return {
    sessionId: "s",
    affinity: "adaptive",
    requestNumber: 5,
    completedRequests: 4,
    currentModel: "a",
    turnsOnCurrentModel: 4,
    turnsSinceSwitch: null,
    consecutiveFailuresCurrent: 0,
    recentLatenciesCurrentMs: [],
    recentLatencyP50Ms: null,
    avgOutputTokens: null,
    outputSamples: 0,
    toolCallRate: 1,
    modelSwitches: 0,
    previousPhase: "implementation",
    anchorComplexity: "high",
    ...over,
  };
}

function cand(id: string, latencyMs = 1_000, quality = 0.8): ModelCandidate {
  return { modelId: id, providerId: "p", latency: { expectedMs: latencyMs }, quality: { score: quality }, cost: { known: false } } as unknown as ModelCandidate;
}

function input(ranking: RankedCandidate[], over: Partial<AffinityInput> = {}, opts: { complexity?: string; tools?: boolean; maxLatencyMs?: number } = {}): AffinityInput {
  const request = {
    tools: opts.tools === false ? undefined : TOOLS,
    constraints: opts.maxLatencyMs ? { maxLatencyMs: opts.maxLatencyMs } : {},
    analysis: { complexity: { level: opts.complexity ?? "high" } },
  } as unknown as AnalyzedRoutingRequest;
  return {
    selection: { ranking, reasons: [], effectiveStrategy: "balanced", confidence: 0.5 },
    candidates: ranking.map((r) => cand(r.modelId)),
    evaluations: ranking.map((r) => ({ modelId: r.modelId, eligible: true, rejectionReasons: [] })),
    request,
    ctx: ctx(),
    cfg,
    strategy: "balanced",
    ...over,
  };
}

const R = (...xs: Array<[string, number]>) => xs.map(([modelId, utility]) => ({ modelId, utility }));

describe("session affinity: modes", () => {
  it("disabled keeps the strategy ranking (request-level routing)", () => {
    const { ranking, outcome } = applySessionAffinity(input(R(["b", 2], ["a", 1]), { ctx: ctx({ affinity: "disabled" }) }));
    expect(ranking[0]!.modelId).toBe("b");
    expect(outcome).toMatchObject({ action: "no_affinity", commit: false });
  });

  it("initial: first agent turn anchors the strategy's choice", () => {
    const { outcome } = applySessionAffinity(input(R(["b", 2], ["a", 1]), { ctx: ctx({ currentModel: null }) }));
    expect(outcome).toMatchObject({ action: "initial", selectedModel: "b", commit: true });
  });

  it("a tool-less side request does not anchor the session", () => {
    const { outcome } = applySessionAffinity(input(R(["b", 2]), { ctx: ctx({ currentModel: null }) }, { tools: false }));
    expect(outcome).toMatchObject({ action: "no_anchor", selectedModel: "b", commit: false });
  });

  it("strict keeps an eligible current model even when the strategy prefers another", () => {
    const { ranking, outcome } = applySessionAffinity(input(R(["b", 5], ["a", 1]), { ctx: ctx({ affinity: "strict" }) }));
    expect(ranking.map((r) => r.modelId)).toEqual(["a", "b"]);
    expect(outcome).toMatchObject({ action: "retain", selectedModel: "a", reasonCode: "strict_affinity" });
  });

  it("strict switches (forced) when the current model is no longer eligible", () => {
    const i = input(R(["b", 2]), { ctx: ctx({ affinity: "strict" }) });
    i.evaluations = [...i.evaluations, { modelId: "a", eligible: false, rejectionReasons: ["model_down"] } as CandidateEvaluation];
    const { outcome } = applySessionAffinity(i);
    expect(outcome).toMatchObject({ action: "forced_switch", selectedModel: "b", reasonCode: "model_down", commit: true });
  });
});

describe("session affinity: hard constraints always win", () => {
  for (const reasons of [["missing_capability:tool_calling"], ["model_excluded"], ["cost_unknown_under_cost_constraint"], ["latency_exceeds_limit"]]) {
    it(`forced switch when the current model is rejected for ${reasons[0]}`, () => {
      for (const affinity of ["strict", "adaptive"] as const) {
        const i = input(R(["b", 0.1]), { ctx: ctx({ affinity }) });
        i.evaluations.push({ modelId: "a", eligible: false, rejectionReasons: reasons } as CandidateEvaluation);
        const { ranking, outcome } = applySessionAffinity(i);
        expect(ranking.map((r) => r.modelId)).not.toContain("a");
        expect(outcome.action).toBe("forced_switch");
        expect(outcome.reasonCode).toBe(`hard_constraint:${reasons[0]}`);
      }
    });
  }

  it("engine never returns an ineligible preferred model (end to end)", async () => {
    const { engine } = makeEngine();
    const d = await engine.decide(req("Fix the bug in src/a.ts and run tests", { tools: TOOLS, constraints: { excludedModelIds: ["large"] }, session: ctx({ currentModel: "large", affinity: "strict" }) }), {
      mode: "intelligent",
      strategy: "balanced",
      decisionId: "rd_x",
    });
    expect(d.selectedModel).not.toBe("large");
    expect(d.ranking).not.toContain("large");
    expect(d.session).toMatchObject({ action: "forced_switch", reasonCode: "hard_constraint:model_excluded" });
  });
});

describe("session affinity: adaptive switching and hysteresis", () => {
  it("retains when the advantage is within the margin", () => {
    const { outcome } = applySessionAffinity(input(R(["b", 1.1], ["a", 1.0])));
    expect(outcome).toMatchObject({ action: "retain", selectedModel: "a", reasonCode: "retain_hysteresis", advantage: 0.1, threshold: 0.15 });
  });

  it("switches when the advantage exceeds the margin after the dwell period", () => {
    const { ranking, outcome } = applySessionAffinity(input(R(["b", 1.5], ["a", 1.0])));
    expect(ranking[0]!.modelId).toBe("b");
    expect(outcome).toMatchObject({ action: "switch", reasonCode: "quality_advantage", commit: true, advantage: 0.5 });
    expect(outcome.explanation).toMatch(/advantage 0\.5 > margin 0\.15/);
  });

  it("minimum dwell blocks an early switch", () => {
    const { outcome } = applySessionAffinity(input(R(["b", 1.5], ["a", 1.0]), { ctx: ctx({ turnsOnCurrentModel: 1 }) }));
    expect(outcome.action).toBe("retain");
    expect(outcome.explanation).toMatch(/dwell 1 < 2/);
  });

  it("cooldown after a switch prevents oscillation", () => {
    const { outcome } = applySessionAffinity(input(R(["b", 1.5], ["a", 1.0]), { ctx: ctx({ turnsSinceSwitch: 1, turnsOnCurrentModel: 4 }) }));
    expect(outcome.action).toBe("retain");
    expect(outcome.explanation).toMatch(/cooldown/);
  });

  it("a phase change that has held for two turns halves the margin (R-51)", () => {
    const base = input(R(["b", 1.1], ["a", 1.0]), { ctx: ctx({ previousPhase: "implementation", recentPhases: ["planning", "planning", "implementation"] }) });
    expect(applySessionAffinity(base).outcome.action).toBe("retain");
    const { outcome } = applySessionAffinity({ ...base, phase: { phase: "implementation", confidence: 0.7 } });
    expect(outcome).toMatchObject({ action: "switch", threshold: 0.075 });
    expect(outcome.explanation).toMatch(/phase planning -> implementation \(held 2 turns\)/);
  });

  it("a low-confidence phase change does not lower the margin", () => {
    const { outcome } = applySessionAffinity({ ...input(R(["b", 1.1], ["a", 1.0]), { ctx: ctx({ recentPhases: ["planning", "implementation"] }) }), phase: { phase: "implementation", confidence: 0.3 } });
    expect(outcome).toMatchObject({ action: "retain", threshold: 0.15 });
  });

  it("a complexity jump of two levels lowers the margin", () => {
    const { outcome } = applySessionAffinity(input(R(["b", 1.1], ["a", 1.0]), { ctx: ctx({ anchorComplexity: "low" }) }, { complexity: "high" }));
    expect(outcome).toMatchObject({ action: "switch", threshold: 0.075 });
  });

  it("repeated failures of the current model trigger a switch regardless of dwell", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 2], ["b", 1]), { ctx: ctx({ consecutiveFailuresCurrent: 2, turnsOnCurrentModel: 0 }) }));
    expect(outcome).toMatchObject({ action: "switch", selectedModel: "b", reasonCode: "repeated_failures" });
  });

  it("one failure is not enough to switch", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 2], ["b", 1]), { ctx: ctx({ consecutiveFailuresCurrent: 1 }) }));
    expect(outcome).toMatchObject({ action: "retain", reasonCode: "strategy_agrees" });
  });

  it("switches to a faster model when the current one repeatedly exceeds the latency limit", () => {
    const i = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [9_000, 12_000, 11_000] }) }, { maxLatencyMs: 8_000 });
    i.candidates = [cand("a", 10_000), cand("b", 3_000)];
    const { outcome } = applySessionAffinity(i);
    expect(outcome).toMatchObject({ action: "switch", selectedModel: "b", reasonCode: "latency_exceeded" });
  });

  it("no latency switch when only one recent turn breached the limit", () => {
    const i = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [1_000, 12_000] }) }, { maxLatencyMs: 8_000 });
    i.candidates = [cand("a", 10_000), cand("b", 3_000)];
    expect(applySessionAffinity(i).outcome.action).toBe("retain");
  });

  describe("without a configured limit (R-27)", () => {
    const hist = (id: string, expectedMs: number, source = "historical", healthPenaltyFactor = 1) =>
      ({ ...cand(id, expectedMs), latency: { expectedMs, source, healthPenaltyFactor } }) as unknown as ModelCandidate;

    it("switches when the last turns took more than 2x the model's expected latency", () => {
      const i = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [21_000, 25_000] }) });
      i.candidates = [hist("a", 10_000), hist("b", 3_000)];
      const { outcome } = applySessionAffinity(i);
      expect(outcome).toMatchObject({ action: "switch", selectedModel: "b", reasonCode: "latency_exceeded" });
      expect(outcome.explanation).toContain("20000 ms");
      expect(outcome.explanation).toContain("2x its typical turn latency");
    });

    it("judges turns against the model's typical turn, not this request's estimate", () => {
      // A small max_tokens makes this request's estimate 1 s; the model's turns typically take 15 s.
      const typical = (id: string, expectedMs: number, typicalTurnMs: number) =>
        ({ ...cand(id, expectedMs), latency: { expectedMs, source: "historical", healthPenaltyFactor: 1, typicalTurnMs } }) as unknown as ModelCandidate;
      const usual = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [15_000, 16_000] }) });
      usual.candidates = [typical("a", 1_000, 15_000), typical("b", 500, 20_000)];
      expect(applySessionAffinity(usual).outcome.action).toBe("retain");
      const slow = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [31_000, 33_000] }) });
      slow.candidates = [typical("a", 1_000, 15_000), typical("b", 500, 20_000)];
      expect(applySessionAffinity(slow).outcome).toMatchObject({ reasonCode: "latency_exceeded" });
    });

    it("does not switch within 2x, nor when the expectation is only the config fallback", () => {
      const within = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [15_000, 19_000] }) });
      within.candidates = [hist("a", 10_000), hist("b", 3_000)];
      expect(applySessionAffinity(within).outcome.action).toBe("retain");

      const noHistory = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [90_000, 90_000] }) });
      noHistory.candidates = [hist("a", 10_000, "config_fallback"), hist("b", 3_000)];
      expect(applySessionAffinity(noHistory).outcome.action).toBe("retain");
    });

    it("takes the health penalty out of the expectation", () => {
      // degraded: 12.5 s estimate = 10 s x 1.25; the limit is 2 x 10 s, not 2 x 12.5 s.
      const i = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [22_000, 23_000] }) });
      i.candidates = [hist("a", 12_500, "historical", 1.25), hist("b", 3_000)];
      expect(applySessionAffinity(i).outcome).toMatchObject({ reasonCode: "latency_exceeded" });
    });

    it("never sets the relative limit below the floor (short turns are noisy)", () => {
      // 2 x 1 s = 2 s, but the floor is 10 s: 5 s turns do not breach.
      const i = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [5_000, 6_000] }) });
      i.candidates = [hist("a", 1_000), hist("b", 300)];
      expect(applySessionAffinity(i).outcome.action).toBe("retain");
      const above = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [11_000, 12_000] }) });
      above.candidates = [hist("a", 1_000), hist("b", 300)];
      const { outcome } = applySessionAffinity(above);
      expect(outcome).toMatchObject({ reasonCode: "latency_exceeded" });
      expect(outcome.explanation).toContain("the relative limit's floor");
    });

    it("can be turned off", () => {
      const off = parseRoutingConfig({ session: { switching: { relativeTurnLatencyFactor: 0 } } }).session;
      const i = input(R(["a", 2], ["b", 1]), { ctx: ctx({ recentLatenciesCurrentMs: [90_000, 90_000] }), cfg: off });
      i.candidates = [hist("a", 10_000), hist("b", 3_000)];
      expect(applySessionAffinity(i).outcome.action).toBe("retain");
    });
  });

  it("does not switch on non-comparable advantages (safe-order rankings without utilities)", () => {
    const { outcome } = applySessionAffinity(input([{ modelId: "b" }, { modelId: "a" }]));
    expect(outcome).toMatchObject({ action: "retain", advantage: null });
  });
});

describe("strategy advantage", () => {
  const cands = new Map<string, ModelCandidate>([
    ["a", { ...cand("a", 1_000, 0.7), cost: { known: true, expectedUsd: 0.01 } } as unknown as ModelCandidate],
    ["b", { ...cand("b", 1_000, 0.9), cost: { known: true, expectedUsd: 0.005 } } as unknown as ModelCandidate],
    ["u", cand("u")],
  ]);
  it("uses quality for quality_first, relative known-cost saving for cheapest", () => {
    expect(strategyAdvantage("quality_first", { modelId: "b" }, { modelId: "a" }, cands)).toBe(0.2);
    expect(strategyAdvantage("cheapest", { modelId: "b" }, { modelId: "a" }, cands)).toBe(0.5);
    expect(strategyAdvantage("cheapest", { modelId: "u" }, { modelId: "a" }, cands)).toBeNull();
  });

  it("cheapest: uses the declared relative cost when neither model is priced, never across bases (issue #6)", () => {
    const proxied = (id: string, units: number) => ({ ...cand(id), costProxy: { relativeCost: units / 100, units } }) as unknown as ModelCandidate;
    const withProxy = new Map<string, ModelCandidate>([
      ["p1", proxied("p1", 400)],
      ["p2", proxied("p2", 100)],
      ["priced", { ...proxied("priced", 50), cost: { known: true, expectedUsd: 0.01 } } as unknown as ModelCandidate],
    ]);
    expect(strategyAdvantage("cheapest", { modelId: "p2" }, { modelId: "p1" }, withProxy)).toBe(0.75);
    expect(strategyAdvantage("cheapest", { modelId: "priced" }, { modelId: "p1" }, withProxy)).toBeNull();
  });
});

describe("session affinity: cut off at max_tokens", () => {
  const T = (over: Partial<SessionRoutingContext>) => ctx({ lastTurnTruncated: true, truncatedModels: ["a"], ...over });

  it("adaptive: forced switch to the best other model, committed", () => {
    const { ranking, outcome } = applySessionAffinity(input(R(["a", 2], ["b", 1], ["c", 0.5]), { ctx: T({}) }));
    expect(outcome).toMatchObject({ action: "forced_switch", reasonCode: "length_truncation", selectedModel: "b", previousModel: "a", commit: true });
    expect(ranking.map((r) => r.modelId)).toEqual(["b", "a", "c"]);
  });

  it("strict: also a forced switch (like a fallback)", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 2], ["b", 1]), { ctx: T({ affinity: "strict" }) }));
    expect(outcome).toMatchObject({ action: "forced_switch", reasonCode: "length_truncation", selectedModel: "b", commit: true });
  });

  it("applies even during dwell and cooldown", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 2], ["b", 1]), { ctx: T({ turnsOnCurrentModel: 0, turnsSinceSwitch: 0 }) }));
    expect(outcome.action).toBe("forced_switch");
  });

  it("skips models that were themselves cut off in this session", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 3], ["b", 2], ["c", 1]), { ctx: T({ truncatedModels: ["a", "b"] }) }));
    expect(outcome).toMatchObject({ action: "forced_switch", selectedModel: "c" });
  });

  it("retains with a reason when every alternative was also cut off", () => {
    const { ranking, outcome } = applySessionAffinity(input(R(["b", 2], ["a", 1]), { ctx: T({ truncatedModels: ["a", "b"] }) }));
    expect(outcome).toMatchObject({ action: "retain", reasonCode: "length_truncation_no_alternative", selectedModel: "a", commit: false });
    expect(ranking[0]!.modelId).toBe("a");
  });

  it("retains with a reason when no other model is eligible", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 1]), { ctx: T({}) }));
    expect(outcome).toMatchObject({ action: "retain", reasonCode: "length_truncation_no_alternative" });
  });

  it("adaptive never switches back to a model that was cut off (strategy prefers it, dwell and cooldown passed)", () => {
    const { outcome } = applySessionAffinity(
      input(R(["a", 5], ["b", 1]), { ctx: ctx({ currentModel: "b", truncatedModels: ["a"], lastTurnTruncated: false, turnsOnCurrentModel: 10, turnsSinceSwitch: 10 }) }),
    );
    expect(outcome).toMatchObject({ action: "retain", selectedModel: "b", reasonCode: "retain_hysteresis" });
    expect(outcome.explanation).toMatch(/a was cut off at max_tokens/);
  });

  it("does nothing when the last turn was not cut off (legacy context without the fields too)", () => {
    expect(applySessionAffinity(input(R(["a", 2], ["b", 1]), { ctx: ctx({ lastTurnTruncated: false, truncatedModels: [] }) })).outcome.action).toBe("retain");
    expect(applySessionAffinity(input(R(["a", 2], ["b", 1]))).outcome.action).toBe("retain");
  });

  it("does nothing when switchOnTruncation is off", () => {
    const off = parseRoutingConfig({ session: { switching: { switchOnTruncation: false } } }).session;
    const { outcome } = applySessionAffinity(input(R(["a", 2], ["b", 1]), { ctx: T({}), cfg: off }));
    expect(outcome.action).toBe("retain");
  });

  it("disabled affinity ignores cut-offs (request-level routing)", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 2], ["b", 1]), { ctx: T({ affinity: "disabled" }) }));
    expect(outcome).toMatchObject({ action: "no_affinity", selectedModel: "a" });
  });

  it("a current model that can no longer serve still reports its own reason first", () => {
    const { outcome } = applySessionAffinity(input(R(["b", 1]), { ctx: T({}), evaluations: [{ modelId: "a", eligible: false, rejectionReasons: ["model_down"] } as unknown as CandidateEvaluation] }));
    expect(outcome).toMatchObject({ action: "forced_switch", reasonCode: "model_down" });
  });
});

// Issue #4 (R-04): a stream that fails after output reached the client cannot be recovered in
// place, so the next turn (the client's retry) must go to another model.
describe("session affinity: mid-stream failure", () => {
  const M = (over: Partial<SessionRoutingContext>) => ctx({ lastTurnMidStreamFailure: true, midStreamFailedModels: ["a"], ...over });

  it("forces a switch away from the model that failed mid-stream (adaptive)", () => {
    const { ranking, outcome } = applySessionAffinity(input(R(["a", 3], ["b", 2]), { ctx: M({}) }));
    expect(outcome).toMatchObject({ action: "forced_switch", reasonCode: "mid_stream_failure", selectedModel: "b", previousModel: "a", commit: true });
    expect(ranking[0]!.modelId).toBe("b");
  });

  it("forces the switch under strict affinity too, ignoring dwell and cooldown", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 3], ["b", 2]), { ctx: M({ affinity: "strict", turnsOnCurrentModel: 0, turnsSinceSwitch: 0 }) }));
    expect(outcome).toMatchObject({ action: "forced_switch", reasonCode: "mid_stream_failure", selectedModel: "b" });
  });

  it("skips models that also failed mid-stream or were cut off in this session", () => {
    const { outcome } = applySessionAffinity(input(R(["a", 4], ["b", 3], ["c", 2], ["d", 1]), { ctx: M({ midStreamFailedModels: ["a", "b"], truncatedModels: ["c"] }) }));
    expect(outcome).toMatchObject({ action: "forced_switch", selectedModel: "d" });
  });

  it("keeps the current model when there is no other usable model", () => {
    const { ranking, outcome } = applySessionAffinity(input(R(["b", 2], ["a", 1]), { ctx: M({ midStreamFailedModels: ["a", "b"] }) }));
    expect(outcome).toMatchObject({ action: "retain", reasonCode: "mid_stream_failure_no_alternative", selectedModel: "a", commit: false });
    expect(ranking[0]!.modelId).toBe("a");
  });

  it("adaptive never switches back to a model that failed mid-stream within the recent window", () => {
    const { outcome } = applySessionAffinity(
      input(R(["a", 5], ["b", 1]), { ctx: ctx({ currentModel: "b", midStreamFailedModels: ["a"], lastTurnMidStreamFailure: false, turnsOnCurrentModel: 10, turnsSinceSwitch: 10 }) }),
    );
    // a is no switch target at all, so b has no alternative.
    expect(outcome).toMatchObject({ action: "retain", reasonCode: "no_alternative", selectedModel: "b" });
  });

  it("adaptive failure and latency switches skip a model that failed mid-stream", () => {
    const { outcome } = applySessionAffinity(
      input(R(["a", 5], ["c", 3], ["b", 1]), {
        ctx: ctx({ currentModel: "b", midStreamFailedModels: ["a"], consecutiveFailuresCurrent: 5, turnsOnCurrentModel: 10, turnsSinceSwitch: 10 }),
      }),
    );
    expect(outcome).toMatchObject({ action: "switch", reasonCode: "repeated_failures", selectedModel: "c" });
  });

  it("does nothing when switchOnMidStreamFailure is off", () => {
    const off = parseRoutingConfig({ session: { switching: { switchOnMidStreamFailure: false } } }).session;
    const { outcome } = applySessionAffinity(input(R(["a", 3], ["b", 2]), { ctx: M({ affinity: "strict" }), cfg: off }));
    expect(outcome).toMatchObject({ action: "retain", reasonCode: "strict_affinity" });
  });
});
