import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  chunk,
  completion,
  readSse,
  sendJson,
  sendSse,
  startMockUpstream,
  textStream,
  toolCallStream,
  type MockUpstream,
} from "../../helpers/mock-upstream.js";
import { post, routingSettled, settled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

/**
 * Test routing config: nim-test (tier small, priced) and oai-test (tier large,
 * unpriced). Low-complexity prompts rank nim-test first; the safe default is
 * nim-test. Tiers here are test data.
 */
const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};

const auth = { authorization: `Bearer ${TEST_KEY}` };
const hi = [{ role: "user", content: "hi there" }];

describe("automatic routing (model 'auto')", () => {
  let upstream: MockUpstream;
  let app: TestApp;

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: ROUTING });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });
  afterEach(async () => {
    await routingSettled(app, 0);
    app.memory!.records.length = 0;
    app.routingMemory!.records.length = 0;
    upstream.requests.length = 0;
  });

  it("selects a model, executes it, and reports the real model", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Hello!" })));
    const res = await post(app, { model: "auto", messages: hi });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.model).toBe("nim-test");
    expect(body.choices[0].message.content).toBe("Hello!");
    expect(res.headers.get("x-routy-model")).toBe("nim-test");
    expect(res.headers.get("x-routy-routing-mode")).toBe("intelligent");
    const decisionId = res.headers.get("x-routy-decision-id");
    expect(decisionId).toMatch(/^rd_/);

    // Upstream got the provider model id and no Routy-specific fields.
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]!.body.model).toBe("meta/test-model");

    await routingSettled(app);
    const inf = app.memory!.records[0]!;
    expect(inf).toMatchObject({ requestedModel: "auto", resolvedModel: "nim-test", status: "success" });
    expect(inf.metadata).toMatchObject({ routing: { decisionId, mode: "intelligent", strategy: "balanced" } });
    const rd = app.routingMemory!.records[0]!;
    expect(rd).toMatchObject({
      decisionId,
      requestId: res.headers.get("x-request-id"),
      mode: "intelligent",
      requestedModel: "auto",
      selectedModel: "nim-test",
      executedModel: "nim-test",
      inferenceStatus: "success",
      fallbackOccurred: false,
      inputTokens: 12,
      outputTokens: 5,
      costKnown: true,
    });
    expect(rd.taskCategory).toBeTruthy();
    expect(rd.candidates.map((c) => c.modelId)).toContain("disabled-model");
    expect(rd.candidates.find((c) => c.modelId === "disabled-model")!.rejectionReasons).toEqual(["model_disabled"]);
    expect(rd.decisionLatencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(rd)).not.toContain("hi there");
  });

  it("accepts routing controls and never forwards them upstream", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({})));
    const res = await post(app, { model: "routy/auto", messages: hi, routing: { strategy: "quality_first", excluded_models: ["nim-test"] } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).model).toBe("oai-test");
    const sent = upstream.requests[0]!.body;
    expect(sent.routing).toBeUndefined();
    expect(Object.keys(sent)).not.toContain("routing");
    await routingSettled(app);
    expect(app.routingMemory!.records[0]!.strategy).toBe("quality_first");
  });

  it("streams with automatic routing", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, textStream()));
    const res = await post(app, { model: "auto", messages: hi, stream: true, stream_options: { include_usage: true } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-routing-mode")).toBe("intelligent");
    const events = await readSse(res);
    expect(events.at(-1)).toBe("[DONE]");
    expect(events[0].model).toBe("nim-test");
    expect(events.map((e: any) => e.choices?.[0]?.delta?.content).filter(Boolean).join("")).toBe("Hello");
    await routingSettled(app);
    expect(app.routingMemory!.records[0]).toMatchObject({ executedModel: "nim-test", inferenceStatus: "success" });
  });

  it("routes tool-calling requests only to tool-capable models and passes tool calls through", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, toolCallStream()));
    const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }];
    const res = await post(app, { model: "auto", messages: [{ role: "user", content: "read a.ts" }], tools, stream: true });
    expect(res.status).toBe(200);
    const events = await readSse(res);
    const calls = events.flatMap((e: any) => e.choices?.[0]?.delta?.tool_calls ?? []);
    expect(calls.some((c: any) => c.function?.name === "read_file")).toBe(true);
    await routingSettled(app);
    const rd = app.routingMemory!.records[0]!;
    expect(rd.candidates.find((c) => c.modelId === "no-tools")!.rejectionReasons).toContain("missing_capability:tool_calling");
    expect(["nim-test", "oai-test"]).toContain(rd.executedModel);
  });

  it("falls back to the next model when the first fails before any response (non-streaming)", async () => {
    upstream.setHandlers(
      (_r, res) => sendJson(res, 503, { error: { message: "overloaded" } }),
      (_r, res) => sendJson(res, 200, completion({ content: "from fallback" })),
    );
    const res = await post(app, { model: "auto", messages: hi });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.model).toBe("oai-test");
    expect(upstream.requests.map((r) => r.body.model)).toEqual(["meta/test-model", "gpt-test"]);
    await routingSettled(app);
    const rd = app.routingMemory!.records[0]!;
    expect(rd).toMatchObject({ selectedModel: "nim-test", executedModel: "oai-test", fallbackOccurred: true });
    expect(rd.fallbackChain).toEqual([{ fromModel: "nim-test", toModel: "oai-test", errorCode: "provider_unavailable", errorKind: "unavailable", latencyMs: expect.any(Number) }]);
    expect(app.memory!.records).toHaveLength(1); // one inference row per client request
    expect(app.memory!.records[0]!.metadata).toMatchObject({ routing: { fallbacks: 1 } });
  });

  it("falls back before the stream starts, but never after bytes were sent", async () => {
    upstream.setHandlers(
      (_r, res) => sendJson(res, 503, { error: { message: "overloaded" } }),
      (_r, res) => sendSse(res, textStream()),
    );
    const ok = await post(app, { model: "auto", messages: hi, stream: true });
    expect(ok.status).toBe(200);
    const events = await readSse(ok);
    expect(events[0].model).toBe("oai-test");
    expect(events.at(-1)).toBe("[DONE]");
    await routingSettled(app);
    app.routingMemory!.records.length = 0;
    app.memory!.records.length = 0;
    upstream.requests.length = 0;

    // Mid-stream failure: error in-band, no second upstream call.
    upstream.setHandlers(async (_r, res, raw) => {
      await sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "partial" })], { end: false, delayMs: 30 });
      raw.destroy();
    });
    const broken = await post(app, { model: "auto", messages: hi, stream: true });
    expect(broken.status).toBe(200);
    const evs = await readSse(broken);
    expect(evs.some((e: any) => e.error)).toBe(true);
    expect(evs).not.toContain("[DONE]");
    expect(upstream.requests).toHaveLength(1);
    await routingSettled(app);
    expect(app.routingMemory!.records[0]).toMatchObject({ fallbackOccurred: false, inferenceStatus: "error" });
  });

  it("does not fall back on a provider validation error", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 400, { error: { message: "context length exceeded" } }));
    const res = await post(app, { model: "auto", messages: hi });
    expect(res.status).toBe(400);
    expect(upstream.requests).toHaveLength(1);
  });

  it("returns 400 no_eligible_model (a routing error) when no model satisfies the request", async () => {
    const res = await post(app, { model: "auto", messages: hi, routing: { excluded_providers: ["nvidia-nim", "openai"] } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toMatchObject({ code: "no_eligible_model", type: "routing_error" });
    expect(upstream.requests).toHaveLength(0);
    await routingSettled(app);
    expect(app.routingMemory!.records[0]).toMatchObject({ inferenceStatus: "not_executed", routingError: "no_eligible_model" });
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ requestedModel: "auto", resolvedModel: null, errorCode: "no_eligible_model" });
  });

  it("explains that unknown pricing cannot satisfy a cost limit", async () => {
    const res = await post(app, { model: "auto", messages: hi, routing: { max_cost_usd: 0.5, excluded_models: ["nim-test"] } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain("pricing is unknown");
  });

  it("validates routing controls strictly", async () => {
    const bad = await post(app, { model: "auto", messages: hi, routing: { strategy: "fastest" } });
    expect(bad.status).toBe(400);
    const unknownKey = await post(app, { model: "auto", messages: hi, routing: { budget: 1 } });
    expect(unknownKey.status).toBe(400);
    const notAllowed = await post(app, { model: "auto", messages: hi, routing: { strategy: "research" } });
    expect(((await notAllowed.json()) as any).error.code).toBe("invalid_routing_control");
  });
});

describe("fixed mode (Phase 1 behaviour) and shadow mode", () => {
  let upstream: MockUpstream;
  let app: TestApp;

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: ROUTING });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });
  afterEach(async () => {
    await routingSettled(app, 0);
    app.memory!.records.length = 0;
    app.routingMemory!.records.length = 0;
    upstream.requests.length = 0;
  });

  it("explicit models are executed as requested with no routing decision", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({})));
    const res = await post(app, { model: "oai-test", messages: hi });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).model).toBe("oai-test");
    expect(res.headers.get("x-routy-decision-id")).toBeNull();
    await settled(app);
    await routingSettled(app, 0);
    expect(app.routingMemory!.records).toHaveLength(0);
    expect(app.memory!.records[0]!.metadata).toEqual({});
  });

  it("rejects routing constraints on an explicit model instead of ignoring them", async () => {
    const res = await post(app, { model: "oai-test", messages: hi, routing: { max_latency_ms: 100 } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("invalid_routing_control");
    const reroute = await post(app, { model: "oai-test", messages: hi, routing: { mode: "intelligent" } });
    expect(reroute.status).toBe(400);
  });

  it("shadow mode keeps the requested model, makes exactly one upstream call, and records the shadow pick", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "from oai" })));
    const res = await post(app, { model: "oai-test", messages: hi, routing: { mode: "shadow" } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).model).toBe("oai-test");
    expect(res.headers.get("x-routy-routing-mode")).toBe("shadow");
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]!.body.model).toBe("gpt-test");
    await routingSettled(app);
    const rd = app.routingMemory!.records[0]!;
    expect(rd).toMatchObject({ mode: "shadow", requestedModel: "oai-test", executedModel: "oai-test", selectedModel: "nim-test", shadowAgreement: false, inferenceStatus: "success" });
    expect(rd.shadowLatencyDeltaMs).toBe(1_000 - 9_000);
    expect(rd.shadowQualityDelta).toBeCloseTo(0.55 - 0.75, 6);
    expect(rd.shadowCostDeltaUsd).toBeNull(); // oai-test has no pricing: the difference is unknown
    expect(upstream.requests).toHaveLength(1);
  });

  it("shadow failures never break the actual inference", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({})));
    const engine = app.routing.engine as any;
    const original = engine.decide;
    engine.decide = async () => {
      throw new Error("shadow exploded");
    };
    try {
      const res = await post(app, { model: "nim-test", messages: hi, routing: { mode: "shadow" } });
      expect(res.status).toBe(200);
      await routingSettled(app);
      expect(app.routingMemory!.records[0]).toMatchObject({ mode: "shadow", executedModel: "nim-test", routingError: "Error: shadow exploded", inferenceStatus: "success" });
    } finally {
      engine.decide = original;
    }
  });

  it("shadow works for streaming requests without altering the stream", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, textStream()));
    const res = await post(app, { model: "oai-test", messages: hi, stream: true, routing: { mode: "shadow" } });
    const events = await readSse(res);
    expect(events[0].model).toBe("oai-test");
    expect(events.at(-1)).toBe("[DONE]");
    await routingSettled(app);
    expect(app.routingMemory!.records[0]).toMatchObject({ mode: "shadow", executedModel: "oai-test" });
    expect(upstream.requests).toHaveLength(1);
  });
});

describe("shadow sampling configuration", () => {
  let upstream: MockUpstream;
  beforeAll(async () => {
    upstream = await startMockUpstream();
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({})));
  });
  afterAll(async () => upstream?.close());

  for (const [rate, expected] of [
    [0, 0],
    [1, 3],
  ] as const) {
    it(`explicitModelMode=shadow with sample rate ${rate} records ${expected} of 3 requests`, async () => {
      const app = await startTestApp({ upstreamUrl: upstream.url, routing: { ...ROUTING, explicitModelMode: "shadow", shadowSampleRate: rate } });
      try {
        for (let i = 0; i < 3; i++) expect((await post(app, { model: "nim-test", messages: hi })).status).toBe(200);
        await settled(app, 3);
        await routingSettled(app, expected);
        expect(app.routingMemory!.records).toHaveLength(expected);
      } finally {
        await app.close();
      }
    });
  }
});

describe("routing inspection, explain and admin auth", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  const ADMIN = "routy-admin-test-key-0000000";

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: ROUTING, adminApiKey: ADMIN });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });

  it("lists strategies, marking research unavailable without a predictor", async () => {
    const body = (await (await fetch(`${app.baseUrl}/v1/routing/strategies`, { headers: auth })).json()) as any;
    expect(body.default_strategy).toBe("balanced");
    const names = body.data.map((s: any) => s.name);
    expect(names).toEqual(expect.arrayContaining(["balanced", "cheapest", "quality_first", "fixed", "research"]));
    expect(body.data.find((s: any) => s.name === "research").available).toBe(false);
  });

  it("lists the routing view of models without upstream ids or secrets", async () => {
    const res = await fetch(`${app.baseUrl}/v1/routing/models`, { headers: auth });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("meta/test-model");
    expect(text).not.toContain("upstream-key");
    const body = JSON.parse(text);
    const nim = body.data.find((m: any) => m.id === "nim-test");
    expect(nim).toMatchObject({ servable: true, tier: "small", pricing_status: "unverified" });
    expect(nim.quality.tier_note).toContain("not measured");
    expect(body.data.find((m: any) => m.id === "oai-test").pricing_status).toBe("unknown");
    // No quality scores loaded: no dataset and no tool sets.
    expect(nim.quality).toMatchObject({ benchmark_dataset: null, benchmark_toolsets: null });
  });

  it("lists 'auto' in /v1/models with capabilities so OpenAI clients can select it", async () => {
    const body = (await (await fetch(`${app.baseUrl}/v1/models/auto`, { headers: auth })).json()) as any;
    expect(body).toMatchObject({ id: "auto", owned_by: "routy", routy: { routing: true, aliases: ["routy/auto"] } });
    expect(body.routy.capabilities.toolCalling).toBe(true);
    expect((await fetch(`${app.baseUrl}/v1/models/routy/auto`, { headers: auth })).status).toBe(200);
  });

  it("explain is a dry run (no upstream call) and requires the admin key when one is set", async () => {
    upstream.requests.length = 0;
    const body = JSON.stringify({ model: "anything", messages: [{ role: "user", content: "Implement a red-black tree in TypeScript" }] });
    const headers = { "content-type": "application/json" };
    const denied = await fetch(`${app.baseUrl}/v1/routing/explain`, { method: "POST", headers: { ...headers, ...auth }, body });
    expect(denied.status).toBe(401);
    const res = await fetch(`${app.baseUrl}/v1/routing/explain`, { method: "POST", headers: { ...headers, authorization: `Bearer ${ADMIN}` }, body });
    expect(res.status).toBe(200);
    const out = (await res.json()) as any;
    expect(out.dry_run).toBe(true);
    expect(out.decision.taskCategory).toBe("code_generation");
    expect(out.decision.candidateModels.length).toBeGreaterThan(0);
    expect(upstream.requests).toHaveLength(0);
  });

  it("analytics endpoints are admin-only and report 503 without PostgreSQL", async () => {
    expect((await fetch(`${app.baseUrl}/v1/analytics/routing/summary`, { headers: auth })).status).toBe(401);
    const res = await fetch(`${app.baseUrl}/v1/analytics/routing/summary`, { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("analytics_unavailable");
  });
});

describe("routing disabled", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: { enabled: false } });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });

  it("treats 'auto' as an unknown model and hides it from /v1/models", async () => {
    const res = await post(app, { model: "auto", messages: hi });
    expect(res.status).toBe(404);
    const list = (await (await fetch(`${app.baseUrl}/v1/models`, { headers: auth })).json()) as any;
    expect(list.data.map((m: any) => m.id)).not.toContain("auto");
  });

  it("rejects shadow requests when routing is disabled", async () => {
    const res = await post(app, { model: "nim-test", messages: hi, routing: { mode: "shadow" } });
    expect(res.status).toBe(400);
  });
});
