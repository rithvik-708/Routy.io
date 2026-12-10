import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../src/core/sessions/session-store.js";
import { chunk, completion, holdUntilClosed, sendJson, sendSse, startMockUpstream, textStream, toolCallStream, usageChunk, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, routingSettled, settled, startTestApp, TEST_KEY, type TestApp } from "../helpers/test-app.js";

// R-37: OpenAI Responses API on /v1/responses, mapped onto the normalized core.

const ROUTING = { safeDefaultModel: "nim-test", models: { "nim-test": { tier: "small" }, "oai-test": { tier: "large" } } };
const TOOLS = [{ type: "function", name: "get_weather", description: "Weather for a city", parameters: { type: "object", properties: { city: { type: "string" } } } }];

async function events(res: Response): Promise<Array<[string, any]>> {
  const out: Array<[string, any]> = [];
  for (const block of (await res.text()).split("\n\n")) {
    const ev = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (ev && data) out.push([ev, JSON.parse(data)]);
  }
  return out;
}

describe("OpenAI Responses API (R-37)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  const store = new InMemorySessionStore();
  const responses = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${app.baseUrl}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TEST_KEY}`, ...headers }, body: JSON.stringify(body) });

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: ROUTING, sessionStore: store, timeoutMs: 250 });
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

  it("takes a string input with instructions and returns a response object", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Canberra", usage: { prompt_tokens: 20, completion_tokens: 3 } })));
    const res = await responses({ model: "nim-test", instructions: "Answer briefly.", input: "Capital of Australia?", max_output_tokens: 50, temperature: 0.3, metadata: { run: "1" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({
      id: expect.stringMatching(/^resp_/),
      object: "response",
      status: "completed",
      model: "nim-test",
      store: false,
      instructions: "Answer briefly.",
      metadata: { run: "1" },
      output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Canberra", annotations: [] }] }],
      usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 },
    });
    expect(body.output[0].id).toMatch(/^msg_/);
    expect(upstream.requests[0]!.body).toMatchObject({
      messages: [
        { role: "system", content: "Answer briefly." },
        { role: "user", content: "Capital of Australia?" },
      ],
      max_tokens: 50,
      temperature: 0.3,
    });
  });

  it("round-trips function calls: items become tool calls and tool messages; reasoning items are dropped", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "call_9", name: "get_weather", arguments: '{"city":"Oslo"}' }] })));
    const res = await responses({
      model: "nim-test",
      tools: TOOLS,
      tool_choice: "required",
      parallel_tool_calls: false,
      input: [
        { role: "developer", content: "Use the tool." },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Weather in Paris, then Oslo?" }] },
        { type: "reasoning", id: "rs_1", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking.", annotations: [] }] },
        { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
        { type: "function_call_output", call_id: "call_1", output: "sunny" },
      ],
    });
    const body = (await res.json()) as any;
    expect(body.output).toEqual([{ id: expect.stringMatching(/^fc_/), type: "function_call", status: "completed", call_id: "call_9", name: "get_weather", arguments: '{"city":"Oslo"}' }]);
    expect(upstream.requests[0]!.body).toMatchObject({
      tools: [{ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: TOOLS[0]!.parameters } }],
      tool_choice: "required",
      parallel_tool_calls: false,
      messages: [
        { role: "system", content: "Use the tool." },
        { role: "user", content: "Weather in Paris, then Oslo?" },
        { role: "assistant", content: "Checking.", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
      ],
    });
  });

  it("maps text.format json_schema onto response_format", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: '{"a":1}' })));
    await responses({ model: "nim-test", input: "x", text: { format: { type: "json_schema", name: "out", schema: { type: "object" }, strict: true } } });
    expect(upstream.requests[0]!.body.response_format).toEqual({ type: "json_schema", json_schema: { name: "out", schema: { type: "object" }, strict: true } });
  });

  it("reports a reply cut off at the token limit as incomplete", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "partial", finish: "length" })));
    const body = (await (await responses({ model: "nim-test", input: "x", max_output_tokens: 5 })).json()) as any;
    expect(body).toMatchObject({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
  });

  it("streams typed events, numbered in order, ending in response.completed", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "Let me " }), chunk({ content: "check." }), ...toolCallStream().slice(1)]));
    const evs = await events(await responses({ model: "nim-test", input: "hi", stream: true, tools: TOOLS }));
    expect(evs.map(([e]) => e)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    evs.forEach(([name, data], i) => {
      expect(data.type).toBe(name);
      expect(data.sequence_number).toBe(i);
    });
    expect(evs[6]![1]).toMatchObject({ output_index: 0, text: "Let me check." });
    expect(evs[12]![1]).toMatchObject({ output_index: 1, arguments: '{"path":"a.ts"}' });
    const final = evs.at(-1)![1].response;
    expect(final.output.map((o: any) => o.type)).toEqual(["message", "function_call", "function_call"]);
    expect(final.output[1]).toMatchObject({ call_id: "call_a", name: "read_file", arguments: '{"path":"a.ts"}' });
    expect(final.usage).toMatchObject({ input_tokens: 30, output_tokens: 20 });
  });

  it("streams response.incomplete for a cut-off, and response.failed for a mid-stream failure", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, [chunk({ content: "partial" }), chunk({}, "length"), usageChunk(5, 5), "[DONE]"]));
    expect((await events(await responses({ model: "nim-test", input: "x", stream: true }))).at(-1)![0]).toBe("response.incomplete");
    upstream.setHandlers(async (_r, r) => {
      await sendSse(r, [chunk({ content: "partial" })], { end: false });
      await holdUntilClosed(r);
    });
    const evs = await events(await responses({ model: "nim-test", input: "x", stream: true }));
    expect(evs.slice(-2).map(([e]) => e)).toEqual(["error", "response.failed"]);
    expect(evs.at(-1)![1].response).toMatchObject({ status: "failed", error: { code: "provider_timeout" } });
  });

  it("rejects what needs stored responses or built-in tools", async () => {
    for (const [extra, param] of [
      [{ previous_response_id: "resp_1" }, "previous_response_id"],
      [{ store: true }, "store"],
      [{ tools: [{ type: "web_search" }] }, "tools.0"],
      [{ tools: [{ type: "file_search", vector_store_ids: ["v"] }] }, "tools.0"],
      [{ input: [{ type: "item_reference", id: "msg_1" }] }, "input.0"],
      [{ input: [{ role: "user", content: [{ type: "input_file", file_id: "f" }] }] }, "input.0.content.0"],
      [{ background: true }, "background"],
    ] as const) {
      const res = await responses({ model: "nim-test", input: "x", ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(((await res.json()) as any).error).toMatchObject({ code: "unsupported_parameter", param });
    }
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${app.baseUrl}/v1/responses/resp_123`, { method, headers: { authorization: `Bearer ${TEST_KEY}` } });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("response_not_found");
    }
    const orphan = await responses({ model: "nim-test", input: [{ type: "function_call_output", call_id: "nope", output: "x" }] });
    expect(orphan.status).toBe(400);
  });

  it("accepts hints that have no upstream equivalent (reasoning, include, prompt_cache_key, store: false)", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const res = await responses({ model: "nim-test", input: "x", store: false, reasoning: { effort: "medium", summary: "auto" }, include: ["reasoning.encrypted_content"], prompt_cache_key: "conv-1" });
    expect(res.status).toBe(200);
    expect(Object.keys(upstream.requests[0]!.body)).not.toContain("reasoning");
  });

  it("routes model auto with session affinity, and records the API format; chat completions is unchanged", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "c1", name: "get_weather", arguments: "{}" }] })));
    const turn = { model: "auto", tools: TOOLS, input: "Weather?" };
    const r1 = await responses(turn, { "x-routy-session-id": "responses-sess-1" });
    const r2 = await responses(turn, { "x-routy-session-id": "responses-sess-1" });
    expect(r1.headers.get("x-routy-session-action")).toBe("initial");
    expect(r2.headers.get("x-routy-session-action")).toBe("retain");
    // Routy controls ride in the body (the SDKs' extra body).
    const r3 = await responses({ ...turn, routing: { session_id: "responses-sess-1" } });
    expect(r3.headers.get("x-routy-session-id")).toBe("responses-sess-1");
    upstream.setHandlers((_r, res) => sendSse(res, textStream()));
    await (await post(app, { model: "nim-test", stream: true, messages: [{ role: "user", content: "hi" }] })).text();
    await routingSettled(app, 3);
    await settled(app, 4);
    expect(app.routingMemory!.records.map((r) => r.apiFormat)).toEqual(["responses", "responses", "responses"]);
    expect(app.memory!.records.map((r) => r.apiFormat).sort()).toEqual(["chat_completions", "responses", "responses", "responses"]);
  });
});
