import { describe, expect, it } from "vitest";
import { estimateLatency } from "../../../src/core/routing/latency/latency-estimator.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { AnalyzedRoutingRequest, ModelCandidate, RankedCandidate } from "../../../src/core/routing/routing.types.js";
import { applySessionAffinity, type AffinityInput } from "../../../src/core/routing/session/session-affinity.js";
import { buildSessionContext, type SessionRoutingContext } from "../../../src/core/routing/session/session-context.js";
import { InMemoryRoutingStats } from "../../../src/core/routing/stats/routing-stats.js";
import type { SessionLease } from "../../../src/core/sessions/session-manager.js";
import type { SessionState, SessionTurn } from "../../../src/core/sessions/session.types.js";
import { TOOLS } from "./helpers.js";

// R-53: latency_exceeded compared raw turn time with 2x the model's typical turn (10 s floor),
// so a turn that wrote a whole file at the model's normal speed counted as slow, and the
// alternative was judged on an estimate for a short reply.

const cfg = parseRoutingConfig({}).session;
const ctx = (over: Partial<SessionRoutingContext> = {}): SessionRoutingContext => ({
  sessionId: "s",
  affinity: "adaptive",
  requestNumber: 53,
  completedRequests: 52,
  currentModel: "laguna",
  turnsOnCurrentModel: 6,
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
});
/** A measured model: decodes at `tps` tokens/s after `ttftMs`; this request's estimate is for `out` tokens. */
const measured = (id: string, o: { tps: number; ttftMs: number; out: number; typicalTurnMs?: number }) =>
  ({
    modelId: id,
    providerId: "nim",
    estimatedOutputTokens: o.out,
    quality: { score: 0.8 },
    cost: { known: false },
    latency: {
      expectedMs: Math.round(o.ttftMs + (o.out * 1000) / o.tps),
      source: "historical",
      sampleCount: 50,
      healthPenaltyFactor: 1,
      decodeMsPerToken: 1000 / o.tps,
      ttftMs: o.ttftMs,
      typicalTurnMs: o.typicalTurnMs ?? 8_000,
    },
  }) as unknown as ModelCandidate;
const R = (...ids: string[]): RankedCandidate[] => ids.map((modelId, i) => ({ modelId, utility: 2 - i }));
function input(c: SessionRoutingContext, candidates: ModelCandidate[], opts: { maxLatencyMs?: number } = {}): AffinityInput {
  return {
    selection: { ranking: R(...candidates.map((x) => x.modelId)), reasons: [], effectiveStrategy: "balanced", confidence: 0.5 },
    candidates,
    evaluations: candidates.map((x) => ({ modelId: x.modelId, eligible: true, rejectionReasons: [] })),
    request: { tools: TOOLS, constraints: opts.maxLatencyMs ? { maxLatencyMs: opts.maxLatencyMs } : {}, analysis: { complexity: { level: "high" } } } as unknown as AnalyzedRoutingRequest,
    ctx: c,
    cfg,
    strategy: "balanced",
  };
}

// laguna: 51 tokens/s, 2 s to first token, this request estimated at 900 tokens (the session's
// average). minimax: faster to start, estimated on a 250-token category default.
const laguna = measured("laguna", { tps: 51, ttftMs: 2_000, out: 900 });
const minimaxShort = measured("minimax", { tps: 60, ttftMs: 1_000, out: 250 });

describe("latency_exceeded judges a turn by its output size (R-53)", () => {
  it("a turn that writes a whole file at the model's normal throughput is not a breach (report B, request 52)", () => {
    // 2,094 tokens at 51 tokens/s is 41 s of decoding: the 40 s turn was not slow.
    const c = ctx({ recentTurnsCurrent: [{ latencyMs: 12_113, outputTokens: 500 }, { latencyMs: 40_147, outputTokens: 2_094 }] });
    expect(applySessionAffinity(input(c, [laguna, measured("minimax", { tps: 200, ttftMs: 1_000, out: 900 })])).outcome).toMatchObject({ action: "retain" });
  });

  it("a turn slow beyond its output is still a breach", () => {
    // 300 tokens take ~6 s to decode; 30 s turns leave ~24 s beyond that, over 2x its 2 s TTFT and the 10 s floor.
    const c = ctx({ recentTurnsCurrent: [{ latencyMs: 30_000, outputTokens: 300 }, { latencyMs: 31_000, outputTokens: 300 }] });
    const { outcome } = applySessionAffinity(input(c, [laguna, measured("minimax", { tps: 200, ttftMs: 1_000, out: 900 })]));
    expect(outcome).toMatchObject({ action: "switch", selectedModel: "minimax", reasonCode: "latency_exceeded" });
    expect(outcome.explanation).toContain("beyond decoding their output at its usual rate");
    expect(outcome.explanation).toContain("for 900 output tokens");
  });

  it("the alternative must be faster on the same expected output, not on an estimate for a short reply", () => {
    const c = ctx({ recentTurnsCurrent: [{ latencyMs: 30_000, outputTokens: 300 }, { latencyMs: 31_000, outputTokens: 300 }] });
    // minimax's own estimate (250 tokens) is 5.2 s against laguna's 19.6 s for 900; at 900 tokens
    // minimax is 16 s: still faster, so it switches, and the reason gives the same-output figure.
    const ok = applySessionAffinity(input(c, [laguna, minimaxShort])).outcome;
    expect(ok).toMatchObject({ reasonCode: "latency_exceeded" });
    expect(ok.explanation).toMatch(/estimated 16000 ms vs 19647 ms for 900 output tokens/);
    // A model that only looks fast because its estimate is for 250 tokens: 30 tokens/s.
    const slowDecoder = measured("minimax", { tps: 30, ttftMs: 1_000, out: 250 });
    expect(slowDecoder.latency.expectedMs).toBeLessThan(laguna.latency.expectedMs);
    expect(applySessionAffinity(input(c, [laguna, slowDecoder])).outcome).toMatchObject({ action: "retain" });
  });

  it("an absolute limit still applies to the whole turn", () => {
    const c = ctx({ recentTurnsCurrent: [{ latencyMs: 40_000, outputTokens: 2_000 }, { latencyMs: 41_000, outputTokens: 2_000 }] });
    expect(applySessionAffinity(input(c, [laguna, measured("minimax", { tps: 200, ttftMs: 1_000, out: 900 })], { maxLatencyMs: 20_000 })).outcome).toMatchObject({
      reasonCode: "latency_exceeded",
    });
  });

  it("without output tokens on the turns, judges the whole turn against the typical turn, as before", () => {
    const c = ctx({ recentTurnsCurrent: [{ latencyMs: 21_000, outputTokens: null }, { latencyMs: 25_000, outputTokens: 300 }] });
    const { outcome } = applySessionAffinity(input(c, [laguna, measured("minimax", { tps: 200, ttftMs: 1_000, out: 900 })]));
    expect(outcome).toMatchObject({ reasonCode: "latency_exceeded" });
    expect(outcome.explanation).toContain("2x its typical turn latency");
  });

  it("counts only turns since the model became current", () => {
    const c = ctx({ recentLatenciesCurrentMs: [60_000, 60_000], recentTurnsCurrent: [{ latencyMs: 60_000, outputTokens: 100 }] });
    expect(applySessionAffinity(input(c, [laguna, measured("minimax", { tps: 200, ttftMs: 1_000, out: 900 })])).outcome.action).toBe("retain");
  });
});

describe("the inputs: decode rate, TTFT and turns since the switch (R-53)", () => {
  it("a historical estimate reports its decode rate and TTFT part", () => {
    const stats = new InMemoryRoutingStats(500, 168, { minRebuildMs: 0 });
    for (let i = 0; i < 6; i++) {
      stats.observe({ modelId: "m", success: true, providerFailure: false, latencyMs: 2_000 + 4_000, ttftMs: 2_000, generationMs: 6_000, outputTokens: 200, timestamp: Date.now() });
    }
    const e = estimateLatency({ modelId: "m", expectedOutputTokens: 100, stats: stats.snapshot(), minSamples: 5, health: "degraded", cfg: parseRoutingConfig({}) });
    expect(e).toMatchObject({ source: "historical", decodeMsPerToken: 20, ttftMs: 2_000, expectedMs: Math.round(4_000 * 1.25) });
  });

  it("the session context lists the current model's successful turns since it became current", () => {
    const turn = (requestNumber: number, model: string, over: Partial<SessionTurn> = {}): SessionTurn => ({
      requestNumber,
      mode: "intelligent",
      model,
      ok: true,
      errorCode: null,
      disconnected: false,
      latencyMs: requestNumber * 1_000,
      outputTokens: requestNumber * 10,
      toolCalls: 1,
      phase: null,
      action: null,
      ...over,
    });
    const state = {
      sessionId: "s",
      currentModel: "laguna",
      currentModelSince: 4,
      currentPhase: null,
      completedCount: 6,
      toolCallCount: 6,
      modelSwitches: 2,
      affinity: { anchorComplexity: "high", lastSwitchAt: 4 },
      recent: [turn(1, "laguna"), turn(2, "minimax"), turn(3, "minimax"), turn(4, "laguna"), turn(5, "laguna", { ok: false }), turn(6, "laguna")],
    } as unknown as SessionState;
    const lease = { ref: { id: "s", source: "routy_header" }, state, requestNumber: 7, revivedFrom: null, finished: false } as SessionLease;
    const c = buildSessionContext(lease, "adaptive");
    expect(c.recentTurnsCurrent).toEqual([
      { latencyMs: 4_000, outputTokens: 40 },
      { latencyMs: 6_000, outputTokens: 60 },
    ]);
    expect(c.recentLatenciesCurrentMs).toEqual([1_000, 4_000, 6_000]);
  });
});
