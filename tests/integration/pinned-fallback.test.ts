import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RoutingConfigInput } from "../../src/core/routing/routing.config.js";
import { chunk, completion, readSse, sendJson, sendSse, startMockUpstream, textStream, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, routingSettled, settled, startTestApp, type TestApp } from "../helpers/test-app.js";

// Issue #5 (R-05): fallback only for model "auto". Decision: an explicit model stays exact by
// default; a client can opt in with routing.fallback_models.

const ROUTING: RoutingConfigInput = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const hi = [{ role: "user", content: "hi there" }];
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }];
type Res = Parameters<typeof sendJson>[0];
const unavailable = (_r: unknown, res: Res) => sendJson(res, 503, { error: { message: "overloaded" } });
const ok = (_r: unknown, res: Res) => sendJson(res, 200, completion({ content: "from fallback" }));

describe("opt-in fallback for explicit models (routing.fallback_models)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: { ...ROUTING, fallback: { maxAttempts: 2 } } });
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
    for (const id of ["nim-test", "oai-test", "no-tools"]) app.modelHealth.recordSuccess(id);
  });

  it("without fallback_models an explicit model is never replaced (unchanged default)", async () => {
    upstream.setHandlers(unavailable, ok);
    const res = await post(app, { model: "nim-test", messages: hi });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("provider_unavailable");
    expect(upstream.requests).toHaveLength(1);
  });

  it("falls back to the listed model when the requested one fails before responding", async () => {
    upstream.setHandlers(unavailable, ok);
    const res = await post(app, { model: "nim-test", messages: hi, routing: { fallback_models: ["oai-test"] } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("oai-test");
    const body = (await res.json()) as any;
    expect(body.model).toBe("oai-test");
    expect(body.choices[0].message.content).toBe("from fallback");
    expect(upstream.requests.map((r) => (r.body as any).model)).toEqual(["meta/test-model", "gpt-test"]);

    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({
      requestedModel: "nim-test",
      resolvedModel: "oai-test",
      status: "success",
      metadata: { fallback: { models: ["oai-test"], chain: [{ fromModel: "nim-test", toModel: "oai-test", errorCode: "provider_unavailable", errorKind: "unavailable" }] } },
    });
    // The failed attempt counts against the requested model's reliability.
    expect(app.routingStats.snapshot().models.get("nim-test")!.successRate).toBeLessThan(1);
  });

  it("serves the requested model's cut-off agent reply instead of falling back (provider failures only)", async () => {
    const cutOff = (_r: unknown, res: Res) =>
      sendJson(res, 200, completion({ content: "", finish: "length", usage: { prompt_tokens: 100, completion_tokens: 4096 } }));
    upstream.setHandlers(cutOff, ok);
    const res = await post(app, { model: "nim-test", messages: hi, tools: TOOLS, routing: { fallback_models: ["oai-test"] } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("nim-test");
    expect(((await res.json()) as any).choices[0].finish_reason).toBe("length");
    expect(upstream.requests).toHaveLength(1);
  });

  it("does not use the fallbacks when the requested model succeeds", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "primary" })));
    const res = await post(app, { model: "nim-test", messages: hi, routing: { fallback_models: ["oai-test"] } });
    expect(res.headers.get("x-routy-model")).toBe("nim-test");
    expect(upstream.requests).toHaveLength(1);
    await settled(app);
    expect(app.memory!.records[0]!.metadata["fallback"]).toEqual({ models: ["oai-test"], chain: [] });
  });

  it("tries the list in order, within fallback.maxAttempts", async () => {
    // nim-alias -> no-tools is the same provider: a 503 (not a 429, which is per key) still falls back there.
    upstream.setHandlers(unavailable, unavailable, ok);
    const res = await post(app, { model: "oai-test", messages: hi, routing: { fallback_models: ["nim-alias", "no-tools"] } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("no-tools");
    expect(upstream.requests).toHaveLength(3);
  });

  it("works for streaming before any output, accepting aliases", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 429, {}), (_r, res) => sendSse(res, textStream()));
    const res = await post(app, { model: "oai-test", stream: true, messages: hi, routing: { fallback_models: ["nim-alias"] } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("nim-test");
    const events = await readSse(res);
    expect(events[0].model).toBe("nim-test");
    expect(events.at(-1)).toBe("[DONE]");
  });

  it("never falls back once output has started, or on the provider rejecting the request", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "par" })]), ok);
    const broken = await post(app, { model: "nim-test", stream: true, messages: hi, routing: { fallback_models: ["oai-test"] } });
    expect((await readSse(broken)).at(-1).error).toBeDefined();
    expect(upstream.requests).toHaveLength(1);

    upstream.requests.length = 0;
    upstream.setHandlers((_r, res) => sendJson(res, 400, { error: { message: "context length exceeded" } }), ok);
    const rejected = await post(app, { model: "nim-test", messages: hi, routing: { fallback_models: ["oai-test"] } });
    expect(rejected.status).toBe(400);
    expect(upstream.requests).toHaveLength(1);
  });

  describe("validation: rejected before anything runs", () => {
    const expectInvalid = async (body: object, message: RegExp) => {
      const res = await post(app, body);
      expect(res.status).toBe(400);
      const err = ((await res.json()) as any).error;
      expect(err).toMatchObject({ code: "invalid_routing_control", param: "routing.fallback_models" });
      expect(err.message).toMatch(message);
      expect(upstream.requests).toHaveLength(0);
    };

    it("with model auto, which already falls back", async () => {
      await expectInvalid({ model: "auto", messages: hi, routing: { fallback_models: ["oai-test"] } }, /applies only to an explicit model/);
    });
    it("an unknown model", async () => {
      await expectInvalid({ model: "nim-test", messages: hi, routing: { fallback_models: ["nope"] } }, /\[0\] 'nope' cannot be used/);
    });
    it("the requested model itself, also through an alias", async () => {
      await expectInvalid({ model: "nim-test", messages: hi, routing: { fallback_models: ["nim-alias"] } }, /repeats 'nim-test'/);
    });
    it("a duplicate entry", async () => {
      await expectInvalid({ model: "nim-test", messages: hi, routing: { fallback_models: ["oai-test", "oai-test"] } }, /\[1\] 'oai-test' repeats/);
    });
    it("a model that lacks a capability the request needs", async () => {
      await expectInvalid({ model: "nim-test", messages: hi, tools: TOOLS, routing: { fallback_models: ["no-tools"] } }, /cannot serve this request: missing tool_calling/);
    });
    it("more models than fallback.maxAttempts", async () => {
      await expectInvalid({ model: "nim-test", messages: hi, routing: { fallback_models: ["oai-test", "no-tools", "nim-alias"] } }, /At most 2 fallback model/);
    });
    it("an empty list", async () => {
      const res = await post(app, { model: "nim-test", messages: hi, routing: { fallback_models: [] } });
      expect(res.status).toBe(400);
    });
  });
});

describe("routing.fallback_models gateway policy", () => {
  let upstream: MockUpstream | undefined;
  let app: TestApp | undefined;
  afterEach(async () => {
    await app?.close();
    await upstream?.close();
  });
  const startWith = async (routing: RoutingConfigInput) => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing });
    return app;
  };
  const body = { model: "nim-test", messages: hi, routing: { fallback_models: ["oai-test"] } };

  it("is refused when the gateway disallows it", async () => {
    const a = await startWith({ ...ROUTING, policy: { allowClientFallbackModels: false } });
    const res = await post(a, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toMatch(/may not set fallback models/);
  });

  it("is refused when fallback is disabled", async () => {
    const a = await startWith({ ...ROUTING, fallback: { enabled: false } });
    const res = await post(a, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toMatch(/Fallback is disabled/);
  });

  it.each<[string, Record<string, string[]>]>([
    ["model", { excludedModelIds: ["oai-test"] }],
    ["provider", { excludedProviderIds: ["openai"] }],
  ])("is refused for a %s the administrator excluded", async (_kind, hardLimits) => {
    const a = await startWith({ ...ROUTING, policy: { hardLimits } });
    upstream!.setHandlers(unavailable, ok);
    const res = await post(a, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toMatchObject({ code: "invalid_routing_control", param: "routing.fallback_models" });
    expect(upstream!.requests).toHaveLength(0);
  });

  it("is capped by the default maxAttempts of 1", async () => {
    const a = await startWith(ROUTING);
    const res = await post(a, { ...body, routing: { fallback_models: ["oai-test", "no-tools"] } });
    expect(((await res.json()) as any).error.message).toMatch(/At most 1 fallback model/);
  });

  it("shadow mode records the executed fallback, and compares routing with the client's choice", async () => {
    const a = await startWith(ROUTING);
    upstream!.setHandlers(unavailable, ok);
    const res = await post(a, { ...body, routing: { mode: "shadow", fallback_models: ["oai-test"] } });
    expect(res.headers.get("x-routy-model")).toBe("oai-test");
    await routingSettled(a, 1);
    expect(a.routingMemory!.records[0]).toMatchObject({
      mode: "shadow",
      requestedModel: "nim-test",
      executedModel: "oai-test",
      fallbackOccurred: true,
      fallbackChain: [{ fromModel: "nim-test", toModel: "oai-test", errorCode: "provider_unavailable" }],
    });
    const rec = a.routingMemory!.records[0]!;
    expect(rec.shadowAgreement).toBe(rec.selectedModel === "nim-test");
  });
});
