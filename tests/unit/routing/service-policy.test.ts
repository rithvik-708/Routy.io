import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ModelRegistry } from "../../../src/core/models/model-registry.js";
import type { ModelConfig } from "../../../src/core/models/model.types.js";
import { DisabledResearchPredictor, HttpResearchPredictor } from "../../../src/core/routing/prediction/research-model.adapter.js";
import { executeWithFallback, isFallbackEligible } from "../../../src/core/routing/reliability/routing-fallback.js";
import { RoutingTimeoutError } from "../../../src/core/routing/routing.engine.js";
import { RoutingService, sampleFraction, type RoutingInput } from "../../../src/core/routing/routing.service.js";
import { InMemoryRoutingStats } from "../../../src/core/routing/stats/routing-stats.js";
import { InMemoryRoutingTelemetrySink, RoutingTelemetryService } from "../../../src/observability/routing-telemetry.service.js";
import { ProviderError, RoutyError } from "../../../src/utils/errors.js";
import { FIXTURE_MODELS, makeEngine, req } from "./helpers.js";

const logger = pino({ level: "silent" });

function makeService(config: Parameters<typeof makeEngine>[0] = {}) {
  const fx = makeEngine(config);
  const sink = new InMemoryRoutingTelemetrySink();
  const telemetry = new RoutingTelemetryService(sink, logger);
  const service = new RoutingService({ engine: fx.engine, models: fx.models, telemetry, stats: new InMemoryRoutingStats(), logger });
  return { ...fx, service, sink, telemetry };
}

const input = (over: Partial<RoutingInput> = {}): RoutingInput => ({
  requestId: "req_policy_0001",
  model: "auto",
  messages: [{ role: "user", content: "hello" }],
  stream: false,
  ...over,
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as RoutyError).code;
  }
  return null;
};

describe("routing mode resolution", () => {
  it("uses intelligent mode only for auto model ids", () => {
    const { service } = makeService();
    expect(service.resolve(input()).mode).toBe("intelligent");
    expect(service.resolve(input({ model: "routy/auto" })).mode).toBe("intelligent");
    expect(service.resolve(input({ model: "small" }))).toMatchObject({ mode: "fixed", decisionId: null });
  });

  it("never reroutes an explicit model", () => {
    const { service } = makeService();
    expect(code(() => service.resolve(input({ model: "small", controls: { mode: "intelligent" } })))).toBe("invalid_routing_control");
    expect(code(() => service.resolve(input({ controls: { mode: "fixed" } })))).toBe("invalid_routing_control");
    expect(code(() => service.resolve(input({ model: "small", controls: { maxCostUsd: 1 } })))).toBe("invalid_routing_control");
  });

  it("lets clients opt into shadow mode when the policy allows it", () => {
    const { service } = makeService();
    expect(service.resolve(input({ model: "small", controls: { mode: "shadow" } })).mode).toBe("shadow");
    const { service: strict } = makeService({ config: { policy: { allowClientShadow: false } } });
    expect(code(() => strict.resolve(input({ model: "small", controls: { mode: "shadow" } })))).toBe("invalid_routing_control");
  });

  it("samples shadow mode deterministically by request id", () => {
    const all = makeService({ config: { explicitModelMode: "shadow", shadowSampleRate: 1 } }).service;
    const none = makeService({ config: { explicitModelMode: "shadow", shadowSampleRate: 0 } }).service;
    expect(all.resolve(input({ model: "small" })).mode).toBe("shadow");
    expect(none.resolve(input({ model: "small" })).mode).toBe("fixed");
    const half = makeService({ config: { explicitModelMode: "shadow", shadowSampleRate: 0.5 } }).service;
    const ids = Array.from({ length: 400 }, (_, i) => `req_sample_${i}`);
    const shadowed = ids.filter((id) => half.resolve(input({ model: "small", requestId: id })).mode === "shadow").length;
    expect(shadowed).toBeGreaterThan(150);
    expect(shadowed).toBeLessThan(250);
    expect(sampleFraction("abc")).toBe(sampleFraction("abc"));
  });

  it("restricts strategies to the allowed list", () => {
    const { service } = makeService({ config: { policy: { allowedStrategies: ["balanced"] } } });
    expect(service.resolve(input({ controls: { strategy: "balanced" } })).strategy).toBe("balanced");
    expect(code(() => service.resolve(input({ controls: { strategy: "cheapest" } })))).toBe("invalid_routing_control");
    // research is not available without a predictor even if allowed
    const { service: s2 } = makeService({ config: { policy: { allowedStrategies: ["research"] } } });
    expect(code(() => s2.resolve(input({ controls: { strategy: "research" } })))).toBe("invalid_routing_control");
  });

  it("intersects client constraints with admin limits: clients can tighten, never loosen", () => {
    const { service } = makeService({
      config: { policy: { hardLimits: { maxEstimatedCostUsd: 0.01, maxLatencyMs: 10_000, minQualityScore: 0.5, excludedProviderIds: ["p9"], excludedModelIds: ["off"] } } },
    });
    const loosen = service.resolve(input({ controls: { maxCostUsd: 5, maxLatencyMs: 60_000, minQualityScore: 0.1 } })).constraints;
    expect(loosen).toMatchObject({ maxEstimatedCostUsd: 0.01, maxLatencyMs: 10_000, minQualityScore: 0.5 });
    const tighten = service.resolve(input({ controls: { maxCostUsd: 0.001, minQualityScore: 0.8, excludedProviders: ["p2"], preferredProviders: ["p9", "p1"] } })).constraints;
    expect(tighten).toMatchObject({ maxEstimatedCostUsd: 0.001, minQualityScore: 0.8 });
    expect(tighten.excludedProviderIds).toEqual(["p9", "p2"]);
    expect(tighten.excludedModelIds).toEqual(["off"]);
    expect(tighten.preferredProviderIds).toEqual(["p1"]);
  });

  it("can forbid client constraints entirely", () => {
    const { service } = makeService({ config: { policy: { allowClientConstraints: false } } });
    expect(code(() => service.resolve(input({ controls: { maxLatencyMs: 100 } })))).toBe("invalid_routing_control");
  });
});

describe("intelligent planning", () => {
  it("returns ranked fallback models (selection first, capped by maxAttempts)", async () => {
    const { service } = makeService({ config: { fallback: { maxAttempts: 2 } } });
    const plan = await service.planIntelligent(input(), service.resolve(input()));
    expect(plan.decision).not.toBeNull();
    expect(plan.models).toHaveLength(3);
    expect(plan.models[0]!.id).toBe(plan.decision!.selectedModel);
    expect(plan.routingError).toBeNull();
  });

  it("turns 'no eligible model' into a 400 routing_error and records it as not executed", async () => {
    const { service, telemetry, sink } = makeService();
    const i = input({ controls: { excludedProviders: ["p1", "p2"] } });
    await expect(service.planIntelligent(i, service.resolve(i))).rejects.toMatchObject({ status: 400, code: "no_eligible_model", type: "routing_error" });
    await telemetry.flush();
    expect(sink.records).toHaveLength(1);
    expect(sink.records[0]).toMatchObject({ inferenceStatus: "not_executed", routingError: "no_eligible_model", selectedModel: null, httpStatus: 400 });
    expect(sink.records[0]!.candidates.length).toBeGreaterThan(0);
  });

  it("explains unknown pricing when a cost limit excludes every model", async () => {
    const models = FIXTURE_MODELS.map((m) => ({ ...m, pricing: null }));
    const { service } = makeService({ models });
    const i = input({ controls: { maxCostUsd: 1 } });
    await expect(service.planIntelligent(i, service.resolve(i))).rejects.toThrow(/pricing is unknown/);
  });

  it("returns 503 no_available_model when only health/availability excluded everything", () => {
    const { service } = makeService();
    const err = service.noEligibleError([
      { modelId: "a", eligible: false, rejectionReasons: ["model_down"] },
      { modelId: "b", eligible: false, rejectionReasons: ["provider_not_configured"] },
    ]);
    expect(err).toMatchObject({ status: 503, code: "no_available_model" });
  });

  it("falls back to the safe default when the engine itself fails (routing failure != inference failure)", async () => {
    const { service, engine } = makeService({ config: { safeDefaultModel: "medium" } });
    (engine as any).decide = async () => {
      throw new RoutingTimeoutError(250);
    };
    const plan = await service.planIntelligent(input(), service.resolve(input()));
    expect(plan.decision).toBeNull();
    expect(plan.models[0]!.id).toBe("medium");
    expect(plan.routingError).toContain("RoutingTimeoutError");
  });
});

describe("routing timeout", () => {
  it("bounds slow async strategy work (predictor) with routingTimeoutMs", async () => {
    const slow = {
      name: "slow",
      enabled: true,
      status: () => ({ name: "slow", enabled: true, detail: "test" }),
      predict: () => new Promise<never>(() => {}),
    };
    const { engine } = makeEngine({ predictor: slow, config: { routingTimeoutMs: 30 } });
    await expect(engine.decide(req("hi"), { mode: "intelligent", strategy: "research", decisionId: "rd_t" })).rejects.toBeInstanceOf(RoutingTimeoutError);
  });
});

describe("research predictor adapter", () => {
  let server: Server;
  let url = "";
  let respond: (body: any) => { status: number; json: unknown } = () => ({ status: 500, json: {} });
  const received: any[] = [];
  beforeAll(async () => {
    server = createServer(async (r, res) => {
      let text = "";
      for await (const c of r) text += c;
      const body = JSON.parse(text);
      received.push(body);
      const out = respond(body);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.json));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/predict`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("the default predictor is disabled and never fabricates predictions", async () => {
    const p = new DisabledResearchPredictor();
    expect(p.enabled).toBe(false);
    await expect(p.predict()).rejects.toThrow(/not deployed/);
    const { engine } = makeEngine();
    const research = engine.listStrategies().find((s) => s.name === "research")!;
    expect(research.available).toBe(false);
  });

  it("sends derived features only (no text by default) and validates the response", async () => {
    // TEST FIXTURE predictions served by a local mock: not real model output.
    respond = (body) => ({
      status: 200,
      json: {
        model_version: "fixture-v0",
        predictions: [
          { model_id: "small", predicted_correctness: 0.2 },
          { model_id: "medium", predicted_correctness: 0.9, predicted_output_tokens: 321 },
          { model_id: "not-a-candidate", predicted_correctness: 1 },
        ],
      },
    });
    const predictor = new HttpResearchPredictor({ url, timeoutMs: 2_000 });
    const { engine } = makeEngine({ predictor });
    const d = await engine.decide(req("SecretPromptWords explain recursion"), { mode: "intelligent", strategy: "research", decisionId: "rd_t" });
    expect(d.selectedModel).toBe("medium");
    expect(d.prediction?.modelVersion).toBe("fixture-v0");
    expect(d.prediction?.predictions.map((p) => p.modelId)).not.toContain("not-a-candidate");
    const sent = received.at(-1);
    expect(sent.schema_version).toBe("routy.predictor.v1");
    expect(sent.text).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain("SecretPromptWords");
    expect(d.candidateModels.find((c) => c.modelId === "medium")?.predictedOutputTokens).toBe(321);
  });

  it("rejects malformed predictions and falls back to balanced, saying so", async () => {
    respond = () => ({ status: 200, json: { model_version: "x", predictions: [{ model_id: "small", predicted_correctness: 7 }] } });
    const { engine } = makeEngine({ predictor: new HttpResearchPredictor({ url, timeoutMs: 2_000 }) });
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "research", decisionId: "rd_t" });
    expect(d.strategy).toContain("research");
    expect(d.reasons.join(" ")).toContain("predictor unavailable");
    expect(d.prediction).toBeUndefined();
  });

  it("only sends text when explicitly enabled", async () => {
    respond = () => ({ status: 200, json: { model_version: "x", predictions: [] } });
    const { engine } = makeEngine({ predictor: new HttpResearchPredictor({ url, timeoutMs: 2_000, sendText: true, maxTextChars: 5 }) });
    await engine.decide(req("abcdefghij"), { mode: "intelligent", strategy: "research", decisionId: "rd_t" });
    expect(received.at(-1).text).toBe("abcde");
  });
});

describe("pre-response fallback", () => {
  const m = (id: string, providerId = "p1") => ({ id, providerId }) as ModelConfig;
  const never = new AbortController().signal;

  it("tries the next model only for provider failures where retrying elsewhere is safe", () => {
    const unavailable = new ProviderError({ kind: "unavailable", providerId: "p1" });
    expect(isFallbackEligible(unavailable, m("a"), m("b"))).toBe(true);
    expect(isFallbackEligible(new ProviderError({ kind: "invalid_request", providerId: "p1" }), m("a"), m("b"))).toBe(false);
    expect(isFallbackEligible(new ProviderError({ kind: "cancelled", providerId: "p1" }), m("a"), m("b"))).toBe(false);
    expect(isFallbackEligible(new ProviderError({ kind: "auth", providerId: "p1" }), m("a"), m("b"))).toBe(false);
    expect(isFallbackEligible(new ProviderError({ kind: "auth", providerId: "p1" }), m("a"), m("b", "p2"))).toBe(true);
    // A key-wide 429 (the default scope): never retried on a sibling model of the same provider (R-16).
    expect(isFallbackEligible(new ProviderError({ kind: "rate_limit", providerId: "p1" }), m("a"), m("b"))).toBe(false);
    // A per-model 429 leaves the siblings callable (R-43).
    expect(isFallbackEligible(new ProviderError({ kind: "rate_limit", providerId: "p1", rateLimitScope: "model" }), m("a"), m("b"))).toBe(true);
    expect(isFallbackEligible(new ProviderError({ kind: "rate_limit", providerId: "p1" }), m("a"), m("b", "p2"))).toBe(true);
    expect(isFallbackEligible(new Error("bug"), m("a"), m("b"))).toBe(false);
  });

  it("records each step and stops at the first success", async () => {
    const calls: string[] = [];
    const out = await executeWithFallback(
      [m("a"), m("b"), m("c")],
      async (model) => {
        calls.push(model.id);
        if (model.id !== "b") throw new ProviderError({ kind: "timeout", providerId: "p1" });
        return "ok";
      },
      { signal: never, enabled: true },
    );
    expect(out.result).toBe("ok");
    expect(calls).toEqual(["a", "b"]);
    expect(out.chain).toEqual([{ fromModel: "a", toModel: "b", errorCode: "provider_timeout", errorKind: "timeout", latencyMs: expect.any(Number) }]);
  });

  it("dates a per-model 429's hold from the failure, not from when a slow fallback finishes (R-48)", async () => {
    const t0 = 1_800_000_000_000;
    let now = t0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const out = await executeWithFallback(
        [m("a"), m("b")],
        async (model) => {
          if (model.id === "a") throw new ProviderError({ kind: "rate_limit", providerId: "p1", rateLimitScope: "model", retryAfterSeconds: 30 });
          now += 100_000; // the fallback's reply takes 100 s
          return "ok";
        },
        { signal: never, enabled: true },
      );
      expect(out.chain[0]).toMatchObject({ errorKind: "rate_limit", rateLimitScope: "model", retryAfterSeconds: 30, holdUntil: t0 + 30_000 });
      // A key-wide 429 holds nothing in the session (the provider limiter covers it).
      const key = await executeWithFallback(
        [m("a"), m("b", "p2")],
        async (model) => {
          if (model.id === "a") throw new ProviderError({ kind: "rate_limit", providerId: "p1", retryAfterSeconds: 30 });
          return "ok";
        },
        { signal: never, enabled: true },
      );
      expect(key.chain[0]!.holdUntil).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("does not fall back when disabled, when the client left, or after the last model", async () => {
    const fail = async () => {
      throw new ProviderError({ kind: "unavailable", providerId: "p1" });
    };
    await expect(executeWithFallback([m("a"), m("b")], fail, { signal: never, enabled: false })).rejects.toBeInstanceOf(ProviderError);
    const ac = new AbortController();
    ac.abort();
    await expect(executeWithFallback([m("a"), m("b")], fail, { signal: ac.signal, enabled: true })).rejects.toBeInstanceOf(ProviderError);
    let n = 0;
    await expect(executeWithFallback([m("a"), m("b")], async () => (n++, fail()), { signal: never, enabled: true })).rejects.toBeInstanceOf(ProviderError);
    expect(n).toBe(2);
  });

  it("ModelRegistry keeps working with routing fixtures", () => {
    const reg = new ModelRegistry(FIXTURE_MODELS, () => true);
    expect(reg.find("small")?.id).toBe("small");
  });
});
