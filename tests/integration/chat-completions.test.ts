import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  chunk,
  completion,
  readSse,
  sendJson,
  sendSse,
  sleep,
  startMockUpstream,
  textStream,
  toolCallStream,
  type MockUpstream,
} from "../helpers/mock-upstream.js";
import { post, settled, startTestApp, TEST_KEY, type TestApp } from "../helpers/test-app.js";

let upstream: MockUpstream;
let app: TestApp;

beforeAll(async () => {
  upstream = await startMockUpstream();
  app = await startTestApp({ upstreamUrl: upstream.url });
});
afterAll(async () => {
  await app.close();
  await upstream.close();
});
beforeEach(() => {
  upstream.requests.length = 0;
  app.memory!.records.length = 0;
});

const hello = { model: "nim-test", messages: [{ role: "user", content: "Say hello" }] };

describe("authentication", () => {
  it("rejects missing and invalid API keys with a standard 401", async () => {
    for (const key of [null, "wrong-key"]) {
      const res = await post(app, hello, key);
      expect(res.status).toBe(401);
      const body = await res.json() as any;
      expect(body.error).toMatchObject({ type: "authentication_error", code: "invalid_api_key" });
      expect(body.error.request_id).toBe(res.headers.get("x-request-id"));
    }
    expect(upstream.requests).toHaveLength(0);
  });

  it("protects /v1/models but leaves /health public", async () => {
    expect((await fetch(`${app.baseUrl}/v1/models`)).status).toBe(401);
    const health = await fetch(`${app.baseUrl}/health`);
    expect(health.status).toBe(200);
    const text = await health.text();
    expect(text).not.toContain("upstream-key");
    expect(JSON.parse(text)).toMatchObject({ telemetry: { sink: "memory" } });
  });
});

describe("POST /v1/chat/completions (non-streaming)", () => {
  it("returns an OpenAI-compatible completion and records telemetry", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Hello!" })));
    const res = await post(app, hello);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("nim-test");
    expect(res.headers.get("x-routy-provider")).toBe("nvidia-nim");
    const requestId = res.headers.get("x-request-id");
    expect(requestId).toMatch(/^req_/);

    const body = await res.json() as any;
    expect(body).toMatchObject({
      object: "chat.completion",
      model: "nim-test",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    });
    expect(body.id).toMatch(/^chatcmpl-/);
    expect(typeof body.created).toBe("number");

    // Public model id was translated to the upstream id.
    expect(upstream.requests[0]!.body.model).toBe("meta/test-model");
    expect(upstream.requests[0]!.headers.authorization).toBe("Bearer nim-upstream-key-xyz");

    await settled(app);
    const t = app.memory!.records[0]!;
    expect(t).toMatchObject({
      requestId,
      requestedModel: "nim-test",
      resolvedModel: "nim-test",
      providerId: "nvidia-nim",
      providerModelId: "meta/test-model",
      streaming: false,
      status: "success",
      httpStatus: 200,
      upstreamStatus: 200,
      retries: 0,
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17, source: "provider" },
      costStatus: "estimated",
      timeToFirstTokenMs: null,
    });
    expect(t.estimatedCostUsd).toBeCloseTo((12 * 1 + 5 * 2) / 1e6, 12);
    expect(t.pricingSnapshot?.version).toBe("test-v1");
    expect(t.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("resolves aliases", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({})));
    const res = await post(app, { ...hello, model: "nim-alias" });
    expect(res.status).toBe(200);
    expect((await res.json() as any).model).toBe("nim-test");
  });

  it("records missing usage as unavailable with no cost", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ usage: null })));
    const res = await post(app, hello);
    expect((await res.json() as any).usage).toBeNull();
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({
      usage: { source: "unavailable", inputTokens: null },
      estimatedCostUsd: null,
      costStatus: "usage_unavailable",
    });
  });
});

describe("model and request errors", () => {
  it("returns 404 model_not_found for unknown models", async () => {
    const res = await post(app, { ...hello, model: "does-not-exist" });
    expect(res.status).toBe(404);
    const body = await res.json() as any;
    expect(body.error).toMatchObject({ code: "model_not_found", param: "model", type: "invalid_request_error" });
    expect(body.error.request_id).toBe(res.headers.get("x-request-id"));
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "error", errorCode: "model_not_found", resolvedModel: null });
  });

  it("returns 400 for disabled models and 503 for models without a configured provider", async () => {
    expect((await (await post(app, { ...hello, model: "disabled-model" })).json() as any).error.code).toBe("model_disabled");
    const res = await post(app, { ...hello, model: "unconfigured-provider" });
    expect(res.status).toBe(503);
    expect((await res.json() as any).error.code).toBe("model_unavailable");
  });

  it("rejects invalid JSON, unknown parameters and unsupported capabilities", async () => {
    const bad = await post(app, "{nope");
    expect(bad.status).toBe(400);
    expect((await bad.json() as any).error.code).toBe("invalid_json");

    const unknown = await post(app, { ...hello, mystery: 1 });
    expect(unknown.status).toBe(400);
    expect((await unknown.json() as any).error).toMatchObject({ code: "unsupported_parameter", param: "mystery" });

    const tools = await post(app, {
      ...hello,
      model: "no-tools",
      tools: [{ type: "function", function: { name: "f" } }],
    });
    expect((await tools.json() as any).error).toMatchObject({ code: "capability_not_supported", param: "tools" });

    const stream = await post(app, { ...hello, model: "no-tools", stream: true });
    expect((await stream.json() as any).error).toMatchObject({ code: "capability_not_supported", param: "stream" });
    expect(upstream.requests).toHaveLength(0);
  });

  // R-55: OpenCode's title request (no tools, small_model routy/auto) carries reasoning_effort:
  // 2.4.5 always sends "low", 1.19.x when the model entry has "reasoning": true.
  it.each([["nim-test"], ["routy/auto"]])("accepts reasoning_effort on %s and does not forward it", async (model) => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Title" })));
    const res = await post(app, { ...hello, model, reasoning_effort: "low", max_tokens: 32 });
    expect(res.status).toBe(200);
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]!.body).not.toHaveProperty("reasoning_effort");
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "success", errorCode: null });
  });

  it("returns the error envelope for unknown routes", async () => {
    const res = await fetch(`${app.baseUrl}/v1/nothing`, { headers: { authorization: `Bearer ${TEST_KEY}` } });
    expect(res.status).toBe(404);
    expect((await res.json() as any).error.code).toBe("not_found");
  });
});

describe("provider failures", () => {
  it.each([
    [503, 503, "provider_unavailable"],
    [429, 429, "provider_rate_limited"],
    [401, 502, "provider_authentication_failed"],
  ])("upstream %i -> %i %s", async (upstreamStatus, status, code) => {
    upstream.setHandlers((_r, res) => sendJson(res, upstreamStatus, { error: { message: "secret upstream detail" } }));
    const res = await post(app, hello);
    expect(res.status).toBe(status);
    const body = await res.json() as any;
    expect(body.error.code).toBe(code);
    expect(JSON.stringify(body)).not.toContain("secret upstream detail");
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "error", errorCode: code, upstreamStatus, httpStatus: status });
  });

  it("normalizes malformed upstream responses", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, "not json at all"));
    const res = await post(app, hello);
    expect(res.status).toBe(502);
    expect((await res.json() as any).error.code).toBe("provider_bad_response");
  });

  it("degrades provider health after repeated failures", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 503, {}));
    for (let i = 0; i < 3; i++) await (await post(app, hello)).text();
    const health = await (await fetch(`${app.baseUrl}/health`)).json() as any;
    const nim = health.providers.find((p: { id: string }) => p.id === "nvidia-nim");
    expect(nim.status).toBe("down");
    expect(health.status).toBe("degraded");
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({})));
    const nimStatus = async () => ((await (await fetch(`${app.baseUrl}/health`)).json()) as any).providers.find((p: { id: string }) => p.id === "nvidia-nim").status;
    await (await post(app, hello)).text();
    // One success ends the outage, but most recent calls still failed: degraded until the window clears.
    expect(await nimStatus()).toBe("degraded");
    for (let i = 0; i < 5; i++) await (await post(app, hello)).text();
    expect(await nimStatus()).toBe("healthy");
  });
});

describe("streaming", () => {
  it("streams OpenAI-compatible SSE chunks ending with [DONE]", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, textStream(), { delayMs: 5 }));
    const res = await post(app, { ...hello, stream: true, stream_options: { include_usage: true } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-cache");
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);

    const events = await readSse(res);
    expect(events.at(-1)).toBe("[DONE]");
    const chunks = events.slice(0, -1);
    for (const c of chunks) expect(c).toMatchObject({ object: "chat.completion.chunk", model: "nim-test" });
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    const text = chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("");
    expect(text).toBe("Hello");
    expect(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason).toBe("stop");
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });

    await settled(app);
    const t = app.memory!.records[0]!;
    expect(t).toMatchObject({ streaming: true, status: "success", usage: { inputTokens: 10, outputTokens: 2, source: "provider" } });
    expect(t.timeToFirstTokenMs).not.toBeNull();
    expect(t.estimatedCostUsd).toBeCloseTo((10 + 4) / 1e6, 12);
  });

  it("delivers chunks incrementally (no buffering)", async () => {
    // The upstream sends the rest only after the client has seen "first": a gateway that
    // buffered the stream would never deliver it (the test then times out), whatever the
    // timing on a loaded runner.
    let release!: () => void;
    const clientSawFirst = new Promise<void>((r) => (release = r));
    upstream.setHandlers(async (_r, res) => {
      await sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "first" })], { end: false });
      await clientSawFirst;
      await sendSse(res, [chunk({}, "stop"), "[DONE]"]);
    });
    const res = await post(app, { ...hello, stream: true });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("first")) {
      const { value } = await reader.read();
      seen += decoder.decode(value);
    }
    expect(seen).not.toContain("[DONE]"); // "first" arrived before the upstream sent the rest
    release();
    await reader.cancel();
    // Let this request's (disconnect) telemetry land before the next test.
    await settled(app);
  });

  it("omits the usage chunk unless requested", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, textStream()));
    const events = await readSse(await post(app, { ...hello, stream: true }));
    expect(events.some((e) => e !== "[DONE]" && e.usage)).toBe(false);
    await settled(app);
    // Usage is still captured for telemetry.
    expect(app.memory!.records[0]!.usage.source).toBe("provider");
  });

  it("passes the upstream's Retry-After on to the client on a 429 (R-16)", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 429, { error: { message: "slow down" } }, { "retry-after": "7" }));
    const res = await post(app, hello);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    await settled(app);
    // A 429 is backpressure on the key, not a broken model.
    expect(app.modelHealth.get("nim-test")?.status ?? "unknown").not.toMatch(/down|degraded/);
  });

  it("returns a normal HTTP error when the upstream fails before streaming starts", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 429, {}));
    const res = await post(app, { ...hello, stream: true });
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json() as any).error.code).toBe("provider_rate_limited");
  });

  it("reports mid-stream failures in-band without a second response", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "par" })]));
    const res = await post(app, { ...hello, stream: true });
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(events).not.toContain("[DONE]");
    expect(events.at(-1).error).toMatchObject({ code: "provider_network_error", request_id: res.headers.get("x-request-id") });
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "error", streaming: true, errorCode: "provider_network_error" });
  });

  it("cancels the upstream request when the client disconnects", async () => {
    let upstreamClosed = false;
    upstream.setHandlers(async (_r, res, raw) => {
      res.on("close", () => {
        upstreamClosed = true;
      });
      await sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "a" })], { end: false });
      for (let i = 0; i < 50 && !res.destroyed; i++) {
        res.write(`data: ${JSON.stringify(chunk({ content: "." }))}\n\n`);
        await sleep(50);
      }
      raw.destroy();
    });
    const ac = new AbortController();
    const res = await post(app, { ...hello, stream: true }, TEST_KEY, ac.signal);
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel().catch(() => {});
    for (let i = 0; i < 40 && !upstreamClosed; i++) await sleep(25);
    expect(upstreamClosed).toBe(true);
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "error", clientDisconnected: true, errorCode: "client_disconnected" });
  });
});

describe("tool calling", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ];

  it("completes a full tool-call round trip", async () => {
    upstream.setHandlers(
      (_r, res) =>
        sendJson(
          res,
          200,
          completion({
            content: null,
            toolCalls: [
              { id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' },
              { id: "call_2", name: "read_file", arguments: '{"path":"b.ts"}' },
            ],
          }),
        ),
      (_r, res) => sendJson(res, 200, completion({ content: "a.ts exports foo; b.ts exports bar." })),
    );

    // Turn 1: the model asks for two tool calls.
    const first = await post(app, { ...hello, tools, tool_choice: "auto" });
    const body1 = await first.json() as any;
    expect(body1.choices[0].finish_reason).toBe("tool_calls");
    expect(body1.choices[0].message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
      { id: "call_2", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } },
    ]);
    expect(upstream.requests[0]!.body.tools[0].function.name).toBe("read_file");

    // Turn 2: the client executed the tools and sends results back.
    const second = await post(app, {
      ...hello,
      tools,
      messages: [
        ...hello.messages,
        body1.choices[0].message,
        { role: "tool", tool_call_id: "call_1", content: "export const foo = 1" },
        { role: "tool", tool_call_id: "call_2", content: "export const bar = 2" },
      ],
    });
    expect((await second.json() as any).choices[0].message.content).toContain("foo");
    const sent = upstream.requests[1]!.body.messages;
    expect(sent[1].tool_calls).toHaveLength(2);
    expect(sent[2]).toEqual({ role: "tool", tool_call_id: "call_1", content: "export const foo = 1" });
    expect(sent[3]).toEqual({ role: "tool", tool_call_id: "call_2", content: "export const bar = 2" });

    await settled(app, 2);
    expect(app.memory!.records[0]).toMatchObject({ finishReason: "tool_calls", toolCallCount: 2 });
  });

  it("streams tool-call deltas preserving ids, names and arguments", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, toolCallStream()));
    const events = await readSse(await post(app, { ...hello, tools, stream: true }));
    const calls = new Map<number, { id?: string; name?: string; args: string }>();
    for (const e of events) {
      if (e === "[DONE]") continue;
      for (const tc of e.choices[0]?.delta?.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { args: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name = tc.function.name;
        cur.args += tc.function?.arguments ?? "";
        calls.set(tc.index, cur);
      }
    }
    expect(calls.get(0)).toEqual({ id: "call_a", name: "read_file", args: '{"path":"a.ts"}' });
    expect(calls.get(1)).toEqual({ id: "call_b", name: "list_dir", args: '{"dir":"."}' });
    expect(events.find((e) => e !== "[DONE]" && e.choices[0]?.finish_reason)?.choices[0].finish_reason).toBe("tool_calls");
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ toolCallCount: 2, finishReason: "tool_calls" });
  });
});

describe("GET /v1/models", () => {
  const auth = { headers: { authorization: `Bearer ${TEST_KEY}` } };

  it("lists only servable models in OpenAI list format", async () => {
    const body = await (await fetch(`${app.baseUrl}/v1/models`, auth)).json() as any;
    expect(body.object).toBe("list");
    // Phase 2 adds the automatic-routing pseudo-model ("auto", routy.routing = true).
    const ids = body.data.filter((m: any) => !m.routy.routing).map((m: { id: string }) => m.id).sort();
    expect(ids).toEqual(["nim-test", "no-tools", "oai-test"]);
    expect(body.data.filter((m: any) => m.routy.routing).map((m: { id: string }) => m.id)).toEqual(["auto"]);
    expect(body.data.find((m: { id: string }) => m.id === "oai-test").routy.pricing).toBeNull();
  });

  it("retrieves a single model, 404 for hidden ones", async () => {
    expect((await (await fetch(`${app.baseUrl}/v1/models/nim-test`, auth)).json() as any).id).toBe("nim-test");
    expect((await fetch(`${app.baseUrl}/v1/models/disabled-model`, auth)).status).toBe(404);
  });
});
