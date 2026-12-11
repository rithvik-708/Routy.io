import { describe, expect, it } from "vitest";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { AnalyzedRoutingRequest, ModelCandidate, RankedCandidate } from "../../../src/core/routing/routing.types.js";
import { applySessionAffinity, type AffinityInput } from "../../../src/core/routing/session/session-affinity.js";
import { preResponseFailures, type SessionRoutingContext } from "../../../src/core/routing/session/session-context.js";
import type { SessionTurn } from "../../../src/core/sessions/session.types.js";
import { TOOLS } from "./helpers.js";

// R-48: sessions forgot pre-response failures, so they switched straight back to a rate-limited
// or stalled model, and one 429 made the fallback the preferred model.

const cfg = parseRoutingConfig({}).session;
const off = parseRoutingConfig({ session: { switching: { avoidFailedModels: false } } }).session;

const ctx = (over: Partial<SessionRoutingContext> = {}): SessionRoutingContext => ({
  sessionId: "s",
  affinity: "adaptive",
  requestNumber: 9,
  completedRequests: 8,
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
const cand = (id: string, latencyMs: number) => ({ modelId: id, providerId: "nim", latency: { expectedMs: latencyMs }, quality: { score: 0.8 }, cost: { known: false } }) as unknown as ModelCandidate;
const R = (...xs: Array<[string, number]>): RankedCandidate[] => xs.map(([modelId, utility]) => ({ modelId, utility }));

function input(ranking: RankedCandidate[], c: SessionRoutingContext, opts: { maxLatencyMs?: number; latencies?: Record<string, number>; session?: typeof cfg } = {}): AffinityInput {
  return {
    selection: { ranking, reasons: [], effectiveStrategy: "balanced", confidence: 0.5 },
    candidates: ranking.map((r) => cand(r.modelId, opts.latencies?.[r.modelId] ?? 1_000)),
    evaluations: ranking.map((r) => ({ modelId: r.modelId, eligible: true, rejectionReasons: [] })),
    request: { tools: TOOLS, constraints: opts.maxLatencyMs ? { maxLatencyMs: opts.maxLatencyMs } : {}, analysis: { complexity: { level: "high" } } } as unknown as AnalyzedRoutingRequest,
    ctx: c,
    cfg: opts.session ?? cfg,
    strategy: "balanced",
  };
}

const turn = (over: Partial<SessionTurn>): SessionTurn => ({
  requestNumber: 1,
  mode: "intelligent",
  model: "laguna",
  ok: true,
  errorCode: null,
  disconnected: false,
  latencyMs: 1_500,
  outputTokens: 200,
  toolCalls: 1,
  phase: "implementation",
  action: "retain",
  ...over,
});

describe("preResponseFailures: what the session remembers (R-48)", () => {
  const now = 1_000_000;
  it("lists failed attempts and failed turns before responding; not key-wide 429s, mid-stream failures or disconnects", () => {
    const r = preResponseFailures(
      [
        turn({ failedAttempts: [{ model: "minimax", errorCode: "provider_timeout", errorKind: "timeout", latencyMs: 120_000 }] }),
        turn({ failedAttempts: [{ model: "ultra", errorCode: "provider_rate_limited", errorKind: "rate_limit", rateLimitScope: "key" }] }),
        turn({ model: "lightning", ok: false, errorCode: "provider_unavailable" }),
        turn({ model: "streamy", ok: false, errorCode: "provider_timeout", midStreamFailure: true }),
        turn({ model: "gone", ok: false, errorCode: "provider_timeout", disconnected: true }),
        turn({ model: "keyed", ok: false, errorCode: "provider_rate_limited", keyRateLimited: true }),
        turn({ model: "bad", ok: false, errorCode: "invalid_request" }),
      ],
      now,
    );
    expect(r.failedModels.sort()).toEqual(["lightning", "minimax"]);
    expect(r.heldModels).toEqual({});
  });

  it("holds a model after a per-model 429 with Retry-After, until the hold ends", () => {
    const t = turn({ failedAttempts: [{ model: "minimax", errorCode: "provider_rate_limited", errorKind: "rate_limit", rateLimitScope: "model", holdUntil: now + 20_000 }] });
    expect(preResponseFailures([t], now)).toEqual({ failedModels: ["minimax"], heldModels: { minimax: now + 20_000 } });
    expect(preResponseFailures([t], now + 20_000).heldModels).toEqual({});
  });
});

describe("session affinity after pre-response failures (R-48)", () => {
  it("does not switch back to a model that timed out (quality_advantage)", () => {
    const { outcome } = applySessionAffinity(input(R(["minimax", 2], ["laguna", 1]), ctx({ failedModels: ["minimax"] })));
    expect(outcome).toMatchObject({ action: "retain", selectedModel: "laguna", reasonCode: "retain_hysteresis", commit: false });
    expect(outcome.explanation).toContain("minimax failed before responding earlier in this session");
  });

  it("does not switch to a model that timed out because the current one is slow (latency_exceeded)", () => {
    const c = ctx({ failedModels: ["minimax"], recentLatenciesCurrentMs: [30_000, 40_000] });
    const latencies = { laguna: 20_000, minimax: 3_000, lightning: 8_000 };
    const r = applySessionAffinity(input(R(["laguna", 2], ["minimax", 1], ["lightning", 0.5]), c, { maxLatencyMs: 10_000, latencies }));
    expect(r.outcome).toMatchObject({ action: "switch", reasonCode: "latency_exceeded", selectedModel: "lightning" });
    const onlyFailed = applySessionAffinity(input(R(["laguna", 2], ["minimax", 1]), c, { maxLatencyMs: 10_000, latencies }));
    expect(onlyFailed.outcome).toMatchObject({ action: "retain", selectedModel: "laguna" });
  });

  it("repeated failures still leave the current model, preferring a target that has not failed", () => {
    const c = ctx({ consecutiveFailuresCurrent: 2, failedModels: ["minimax", "laguna"] });
    expect(applySessionAffinity(input(R(["minimax", 2], ["lightning", 1], ["laguna", 0.5]), c)).outcome).toMatchObject({ reasonCode: "repeated_failures", selectedModel: "lightning" });
    expect(applySessionAffinity(input(R(["minimax", 2], ["laguna", 0.5]), c)).outcome).toMatchObject({ reasonCode: "repeated_failures", selectedModel: "minimax" });
  });

  it("a held preferred model is skipped for the turn and kept (strict too)", () => {
    for (const affinity of ["adaptive", "strict"] as const) {
      const c = ctx({ affinity, currentModel: "minimax", heldModels: { minimax: Date.now() + 30_000 }, failedModels: ["minimax"] });
      const { ranking, outcome } = applySessionAffinity(input(R(["minimax", 2], ["laguna", 1]), c));
      expect(ranking[0]!.modelId).toBe("laguna");
      expect(outcome).toMatchObject({ action: "forced_switch", selectedModel: "laguna", reasonCode: "preferred_rate_limited", commit: false });
      expect(outcome.explanation).toMatch(/minimax stays the preferred model/);
    }
  });

  it("session.switching.avoidFailedModels: false restores the earlier behaviour", () => {
    const c = ctx({ failedModels: ["minimax"], heldModels: { laguna: Date.now() + 30_000 } });
    expect(applySessionAffinity(input(R(["minimax", 2], ["laguna", 1]), c, { session: off })).outcome).toMatchObject({ action: "switch", selectedModel: "minimax" });
  });
});
