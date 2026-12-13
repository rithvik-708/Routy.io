import { describe, expect, it } from "vitest";
import { isCutOffReply, type CutOffInput } from "../../../src/core/inference/truncation.js";
import type { ModelConfig } from "../../../src/core/models/model.types.js";
import { applyTruncationAdjustment } from "../../../src/core/routing/quality/truncation-adjustment.js";
import { executeWithFallback, type ResultRejection } from "../../../src/core/routing/reliability/routing-fallback.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { QualityEstimate } from "../../../src/core/routing/routing.types.js";
import { EMPTY_STATS, InMemoryRoutingStats, type RoutingStatsSnapshot, type StatsObservation } from "../../../src/core/routing/stats/routing-stats.js";
import { ProviderError } from "../../../src/utils/errors.js";

// Issue #2 (R-02): the router never learned from replies cut off at max_tokens.

describe("isCutOffReply", () => {
  const base: CutOffInput = { status: "success", finishReason: "length", toolCallCount: 0, clientDisconnected: false, requestHadTools: true };

  it("is an agent turn that stopped at the token limit without tool calls", () => {
    expect(isCutOffReply(base)).toBe(true);
  });

  it.each<[string, Partial<CutOffInput>]>([
    ["finished normally", { finishReason: "stop" }],
    ["stopped for tool calls", { finishReason: "tool_calls" }],
    ["unknown finish reason", { finishReason: null }],
    ["still returned tool calls", { toolCallCount: 1 }],
    ["side request without tools", { requestHadTools: false }],
    ["failed", { status: "error" }],
    ["client disconnected", { clientDisconnected: true }],
  ])("is not a cut-off when it %s", (_name, patch) => {
    expect(isCutOffReply({ ...base, ...patch })).toBe(false);
  });
});

describe("InMemoryRoutingStats cut-off rate", () => {
  const obs = (o: Partial<StatsObservation>): StatsObservation => ({
    modelId: "m",
    category: "code_generation",
    success: true,
    providerFailure: false,
    latencyMs: 1000,
    ttftMs: 200,
    generationMs: 900,
    outputTokens: 80,
    timestamp: Date.now(),
    agentTurn: true,
    truncated: false,
    ...o,
  });

  it("computes the rate per model and per model and category, over successful agent turns", () => {
    const s = new InMemoryRoutingStats();
    s.observe(obs({ truncated: true }));
    s.observe(obs({ truncated: true, category: "code_debugging" }));
    s.observe(obs({}));
    s.observe(obs({}));
    s.observe(obs({ agentTurn: false, truncated: false })); // side request: not counted
    s.observe(obs({ success: false, providerFailure: true, truncated: false })); // provider failure: not counted
    const snap = s.snapshot();
    expect(snap.models.get("m")!.truncation).toEqual({ sampleCount: 4, truncatedCount: 2, rate: 0.5 });
    expect(snap.truncationByCategory.get("m|code_generation")).toEqual({ sampleCount: 3, truncatedCount: 1, rate: 1 / 3 });
    expect(snap.truncationByCategory.get("m|code_debugging")).toEqual({ sampleCount: 1, truncatedCount: 1, rate: 1 });
  });

  it("counts a discarded cut-off reply only towards the cut-off rate", () => {
    const s = new InMemoryRoutingStats();
    s.observe(obs({}));
    s.observe(obs({ truncated: true, truncationOnly: true, latencyMs: 0, ttftMs: null, outputTokens: null }));
    const m = s.snapshot().models.get("m")!;
    expect(m.truncation).toEqual({ sampleCount: 2, truncatedCount: 1, rate: 0.5 });
    expect(m.sampleCount).toBe(1); // reliability and latency are untouched
    expect(m.successRate).toBe(1);
    expect(m.latencyP50Ms).toBe(1000);
  });

  it("reports cut-offs for a model that has nothing but discarded replies", () => {
    const s = new InMemoryRoutingStats();
    s.observe(obs({ modelId: "x", truncated: true, truncationOnly: true }));
    expect(s.snapshot().models.get("x")).toMatchObject({ sampleCount: 0, truncation: { sampleCount: 1, truncatedCount: 1, rate: 1 } });
  });

  it("drops observations outside the window", () => {
    const s = new InMemoryRoutingStats(500, 1);
    s.observe(obs({ truncated: true, timestamp: Date.now() - 2 * 3_600_000 }));
    s.observe(obs({}));
    expect(s.snapshot().models.get("m")!.truncation).toEqual({ sampleCount: 1, truncatedCount: 0, rate: 0 });
  });
});

describe("applyTruncationAdjustment", () => {
  const q: QualityEstimate = { score: 0.8, source: "benchmark_dev_category", sampleCount: 10 };
  const snap = (over: Partial<RoutingStatsSnapshot>): RoutingStatsSnapshot => ({ ...EMPTY_STATS, ...over });
  const withModel = (sampleCount: number, truncatedCount: number) =>
    new Map([["m", { modelId: "m", sampleCount: 10, truncation: { sampleCount, truncatedCount, rate: truncatedCount / sampleCount } }]]);
  const args = (stats: RoutingStatsSnapshot, enabled = true) => ({ modelId: "m", category: "code_generation" as const, stats, minSamples: 5, enabled });

  it("scales quality by (1 - rate) using the category rate first", () => {
    const stats = snap({
      models: withModel(10, 1),
      truncationByCategory: new Map([["m|code_generation", { sampleCount: 8, truncatedCount: 6, rate: 0.75 }]]),
    });
    expect(applyTruncationAdjustment(q, args(stats))).toEqual({
      ...q,
      score: 0.2,
      truncation: { rawScore: 0.8, rate: 0.75, sampleCount: 8, scope: "category" },
    });
  });

  it("backs off to the model's overall rate when the category has too few samples", () => {
    const stats = snap({
      models: withModel(10, 5),
      truncationByCategory: new Map([["m|code_generation", { sampleCount: 2, truncatedCount: 2, rate: 1 }]]),
    });
    expect(applyTruncationAdjustment(q, args(stats))).toMatchObject({ score: 0.4, truncation: { rate: 0.5, scope: "model" } });
  });

  it("changes nothing without enough samples, without a quality estimate, or when disabled", () => {
    expect(applyTruncationAdjustment(q, args(snap({ models: withModel(4, 4) })))).toBe(q);
    expect(applyTruncationAdjustment(undefined, args(snap({ models: withModel(10, 5) })))).toBeUndefined();
    expect(applyTruncationAdjustment(q, args(snap({ models: withModel(10, 5) }), false))).toBe(q);
  });

  it("records a zero rate without changing the score", () => {
    expect(applyTruncationAdjustment(q, args(snap({ models: withModel(10, 0) })))).toEqual({
      ...q,
      truncation: { rawScore: 0.8, rate: 0, sampleCount: 10, scope: "model" },
    });
  });
});

describe("executeWithFallback with rejectResult", () => {
  const m = (id: string) => ({ id, providerId: "p1" }) as ModelConfig;
  const never = new AbortController().signal;
  const cutOff: ResultRejection = { errorCode: "length_truncation", errorKind: "length", discardedInputTokens: 10, discardedOutputTokens: 4096 };
  const rejectCut = (r: string) => (r === "cut" ? cutOff : null);

  it("discards a rejected result and serves the next model", async () => {
    const calls: string[] = [];
    const out = await executeWithFallback([m("a"), m("b")], async (model) => (calls.push(model.id), model.id === "a" ? "cut" : "ok"), {
      signal: never,
      enabled: true,
      rejectResult: rejectCut,
    });
    expect(out.result).toBe("ok");
    expect(out.model.id).toBe("b");
    expect(calls).toEqual(["a", "b"]);
    expect(out.chain).toEqual([{ fromModel: "a", toModel: "b", ...cutOff, latencyMs: expect.any(Number) }]);
  });

  it("serves a rejected result as is after the last model, when disabled, or when the client left", async () => {
    const attempt = async () => "cut";
    expect((await executeWithFallback([m("a"), m("b")], attempt, { signal: never, enabled: true, rejectResult: rejectCut })).chain).toHaveLength(1);
    const disabled = await executeWithFallback([m("a"), m("b")], attempt, { signal: never, enabled: false, rejectResult: rejectCut });
    expect(disabled).toMatchObject({ result: "cut", chain: [] });
    expect(disabled.model.id).toBe("a");
    const ac = new AbortController();
    ac.abort();
    expect((await executeWithFallback([m("a"), m("b")], attempt, { signal: ac.signal, enabled: true, rejectResult: rejectCut })).chain).toEqual([]);
  });

  it("serves the discarded result when every later attempt fails, rather than the error", async () => {
    const attempt = async (model: ModelConfig) => {
      if (model.id === "a") return "cut";
      throw new ProviderError({ kind: model.id === "b" ? "timeout" : "invalid_request", providerId: "p2" });
    };
    // The next model fails with nothing after it.
    const last = await executeWithFallback([m("a"), m("b")], attempt, { signal: never, enabled: true, rejectResult: rejectCut });
    expect(last).toMatchObject({ result: "cut" });
    expect(last.model.id).toBe("a");
    // A later model fails with an error that never falls back.
    const ineligible = await executeWithFallback([m("a"), m("b"), m("c")], attempt, { signal: never, enabled: true, rejectResult: rejectCut });
    expect(ineligible.result).toBe("cut");
    expect(ineligible.chain.map((s) => s.toModel)).toEqual(["b", "c"]);
    // The client left: the error stands.
    const ac = new AbortController();
    const leaving = async (model: ModelConfig) => {
      if (model.id === "a") return "cut";
      ac.abort();
      throw new ProviderError({ kind: "cancelled", providerId: "p2" });
    };
    await expect(executeWithFallback([m("a"), m("b")], leaving, { signal: ac.signal, enabled: true, rejectResult: rejectCut })).rejects.toThrow();
  });

  it("mixes provider failures and rejections in one chain", async () => {
    const out = await executeWithFallback(
      [m("a"), m("b"), m("c")],
      async (model) => {
        if (model.id === "a") throw new ProviderError({ kind: "timeout", providerId: "p1" });
        return model.id === "b" ? "cut" : "ok";
      },
      { signal: never, enabled: true, rejectResult: rejectCut },
    );
    expect(out.result).toBe("ok");
    expect(out.chain.map((s) => s.errorCode)).toEqual(["provider_timeout", "length_truncation"]);
  });
});

describe("routing config", () => {
  it("enables the truncation fallback and quality adjustment by default, and both can be turned off", () => {
    const d = parseRoutingConfig({});
    expect(d.fallback.onTruncation).toBe(true);
    expect(d.quality.truncationAdjustment.enabled).toBe(true);
    const off = parseRoutingConfig({ fallback: { onTruncation: false }, quality: { truncationAdjustment: { enabled: false } } });
    expect(off.fallback.onTruncation).toBe(false);
    expect(off.quality.truncationAdjustment.enabled).toBe(false);
  });

  it("rejects unknown keys in the new sections", () => {
    expect(() => parseRoutingConfig({ quality: { truncationAdjustment: { enabled: true, threshold: 0.5 } } })).toThrow();
  });
});
