import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../src/core/sessions/session-store.js";
import { chunk, completion, holdUntilClosed, sendJson, sendSse, startMockUpstream, toolCallStream, usageChunk, type MockUpstream } from "../helpers/mock-upstream.js";
import { routingSettled, settled, startTestApp, TEST_KEY, type TestApp } from "../helpers/test-app.js";

// R-37: Anthropic Messages API on /v1/messages, mapped onto the normalized core.

const ROUTING = { safeDefaultModel: "nim-test", models: { "nim-test": { tier: "small" }, "oai-test": { tier: "large" } } };
const TOOLS = [{ name: "get_weather", description: "Weather for a city", input_schema: { type: "object", properties: { city: { type: "string" } } } }];

/** Parse an Anthropic-style SSE body into [event, data] pairs. */
async function events(res: Response): Promise<Array<[string, any]>> {
  const out: Array<[string, any]> = [];
  for (const block of (await res.text()).split("\n\n")) {
    const ev = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (ev && data) out.push([ev, JSON.parse(data)]);
  }
  return out;
}

describe("Anthropic Messages API (R-37)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  const store = new InMemorySessionStore();
  const messages = (body: unknown, headers: Record<string, string> = { "x-api-key": TEST_KEY, "anthropic-version": "2023-06-01" }) =>
    fetch(`${app.baseUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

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

  it("maps a request onto Chat Completions and the reply back into a message", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Canberra", usage: { prompt_tokens: 20, completion_tokens: 3 } })));
    const res = await messages({
      model: "nim-test",
      max_tokens: 50,
      system: [{ type: "text", text: "Answer briefly.", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "Capital of Australia?", cache_control: { type: "ephemeral" } }] }],
      stop_sequences: ["\n\n"],
      temperature: 0.2,
      metadata: { user_id: "user-42" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: expect.stringMatching(/^msg_/),
      type: "message",
      role: "assistant",
      model: "nim-test",
      content: [{ type: "text", text: "Canberra" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 3 },
    });
    expect(upstream.requests[0]!.body).toMatchObject({
      messages: [
        { role: "system", content: "Answer briefly." },
        { role: "user", content: "Capital of Australia?" },
      ],
      max_tokens: 50,
      stop: ["\n\n"],
      temperature: 0.2,
      user: "user-42",
    });
  });

  it("round-trips tool use: tool_use and tool_result blocks become tool calls and tool messages", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "call_9", name: "get_weather", arguments: '{"city":"Oslo"}' }] })));
    const res = await messages({
      model: "nim-test",
      max_tokens: 100,
      tools: TOOLS,
      tool_choice: { type: "any", disable_parallel_tool_use: true },
      messages: [
        { role: "user", content: "Weather in Paris, then Oslo?" },
        { role: "assistant", content: [{ type: "thinking", thinking: "plan", signature: "sig" }, { type: "text", text: "Checking." }, { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny" }, { type: "text", text: "Now Oslo." }] },
      ],
    });
    const body = (await res.json()) as any;
    expect(body.stop_reason).toBe("tool_use");
    expect(body.content).toEqual([{ type: "tool_use", id: "call_9", name: "get_weather", input: { city: "Oslo" } }]);
    expect(upstream.requests[0]!.body).toMatchObject({
      tools: [{ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: TOOLS[0]!.input_schema } }],
      tool_choice: "required",
      parallel_tool_calls: false,
      messages: [
        { role: "user", content: "Weather in Paris, then Oslo?" },
        { role: "assistant", content: "Checking.", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
        { role: "tool", tool_call_id: "toolu_1", content: "sunny" },
        { role: "user", content: "Now Oslo." },
      ],
    });
  });

  it("marks failed tool results and maps a named tool_choice", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    await messages({
      model: "nim-test",
      max_tokens: 10,
      tools: TOOLS,
      tool_choice: { type: "tool", name: "get_weather" },
      messages: [
        { role: "user", content: "x" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "get_weather", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "city missing" }], is_error: true }] },
      ],
    });
    expect(upstream.requests[0]!.body.tool_choice).toEqual({ type: "function", function: { name: "get_weather" } });
    expect(upstream.requests[0]!.body.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "t1", content: "Error: city missing" });
  });

  it("streams text and tool use in the Anthropic event format", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "Let me " }), chunk({ content: "check." }), ...toolCallStream().slice(1)]));
    const res = await messages({ model: "nim-test", max_tokens: 100, stream: true, tools: TOOLS, messages: [{ role: "user", content: "hi" }] });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const evs = await events(res);
    expect(evs.map(([e]) => e)).toEqual([
      "message_start",
      "ping",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    for (const [name, data] of evs) expect(data.type).toBe(name);
    expect(evs[2]![1]).toEqual({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    expect(evs[6]![1].content_block).toEqual({ type: "tool_use", id: "call_a", name: "read_file", input: {} });
    expect(evs[7]![1].delta).toEqual({ type: "input_json_delta", partial_json: '{"path":' });
    expect(evs[10]![1]).toMatchObject({ index: 2, content_block: { type: "tool_use", id: "call_b", name: "list_dir" } });
    expect(evs[13]![1]).toEqual({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { input_tokens: 30, output_tokens: 20 } });
  });

  it("returns the model's reasoning as thinking blocks only when thinking is enabled", async () => {
    const reasoningStream = () => [chunk({ role: "assistant", content: "" }), chunk({ reasoning_content: "hmm" }), chunk({ content: "Done." }), chunk({}, "stop"), usageChunk(5, 5), "[DONE]"];
    upstream.setHandlers((_r, res) => sendSse(res, reasoningStream()));
    const on = await events(await messages({ model: "nim-test", max_tokens: 50, stream: true, thinking: { type: "enabled", budget_tokens: 1024 }, messages: [{ role: "user", content: "hi" }] }));
    expect(on.find(([e]) => e === "content_block_start")![1].content_block).toEqual({ type: "thinking", thinking: "", signature: "" });
    expect(on.some(([, d]) => d.delta?.type === "thinking_delta" && d.delta.thinking === "hmm")).toBe(true);
    upstream.setHandlers((_r, res) => sendSse(res, reasoningStream()));
    const off = await events(await messages({ model: "nim-test", max_tokens: 50, stream: true, messages: [{ role: "user", content: "hi" }] }));
    expect(off.filter(([e]) => e === "content_block_start").map(([, d]) => d.content_block.type)).toEqual(["text"]);
  });

  it("maps finish reasons onto stop reasons", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "partial", finish: "length" })));
    expect(((await (await messages({ model: "nim-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] })).json()) as any).stop_reason).toBe("max_tokens");
  });

  it("accepts the key as x-api-key or Bearer, and answers errors in the Anthropic envelope", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const ok = { model: "nim-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] };
    expect((await messages(ok, { authorization: `Bearer ${TEST_KEY}` })).status).toBe(200);
    const noKey = await messages(ok, {});
    expect(noKey.status).toBe(401);
    expect(await noKey.json()).toMatchObject({ type: "error", error: { type: "authentication_error", routy_code: "invalid_api_key" } });
    const missing = await messages({ model: "nim-test", messages: [{ role: "user", content: "x" }] });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ type: "error", error: { type: "invalid_request_error", message: expect.stringContaining("max_tokens") } });
    const unknownModel = await messages({ ...ok, model: "nope" });
    expect(unknownModel.status).toBe(404);
    expect(((await unknownModel.json()) as any).error.type).toBe("not_found_error");
  });

  it("rejects what it cannot honour instead of ignoring it", async () => {
    const base = { model: "nim-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] };
    for (const [extra, param] of [
      [{ top_k: 5 }, "top_k"],
      [{ tools: [{ type: "web_search_20250305", name: "web_search" }] }, "tools.0"],
      [{ messages: [{ role: "user", content: [{ type: "search_result", source: "x", title: "t", content: [] }] }] }, "messages.0.content.0"],
      [{ mcp_servers: [{ url: "x" }] }, "mcp_servers"],
      [{ frequency_penalty: 1 }, "frequency_penalty"],
    ] as const) {
      const res = await messages({ ...base, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(((await res.json()) as any).error).toMatchObject({ type: "invalid_request_error", routy_code: "unsupported_parameter", param });
    }
    // A document needs a model with the documents capability on an Anthropic provider (#136).
    const doc = await messages({ ...base, messages: [{ role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "x" } }] }] });
    expect(doc.status).toBe(400);
    const orphan = await messages({ ...base, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "nope", content: "x" }] }] });
    expect(orphan.status).toBe(400);
  });

  it("reports an upstream failure in the envelope, and a mid-stream failure as an error event", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 500, { error: { message: "boom" } }));
    const res = await messages({ model: "nim-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(((await res.json()) as any).type).toBe("error");

    upstream.setHandlers(async (_r, r) => {
      await sendSse(r, [chunk({ role: "assistant", content: "" }), chunk({ content: "partial" })], { end: false });
      await holdUntilClosed(r);
    });
    const evs = await events(await messages({ model: "nim-test", max_tokens: 5, stream: true, messages: [{ role: "user", content: "x" }] }));
    expect(evs.at(-1)).toEqual(["error", expect.objectContaining({ type: "error", error: expect.objectContaining({ routy_code: "provider_timeout" }) })]);
  });

  it("count_tokens returns an input-token estimate", async () => {
    const res = await fetch(`${app.baseUrl}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TEST_KEY },
      body: JSON.stringify({ model: "nim-test", system: "be brief", messages: [{ role: "user", content: "hello ".repeat(100) }], tools: TOOLS }),
    });
    expect(res.status).toBe(200);
    const { input_tokens } = (await res.json()) as { input_tokens: number };
    expect(input_tokens).toBeGreaterThan(150);
    expect(input_tokens).toBeLessThan(400);
    expect(upstream.requests).toHaveLength(0);
  });

  it("routes model auto with session affinity, and records the API format", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ toolCalls: [{ id: "c1", name: "get_weather", arguments: "{}" }] })));
    const turn = { model: "auto", max_tokens: 50, tools: TOOLS, messages: [{ role: "user", content: "Weather?" }] };
    const headers = { "x-api-key": TEST_KEY, "x-routy-session-id": "anthropic-sess-1" };
    const r1 = await messages(turn, headers);
    const r2 = await messages(turn, headers);
    expect(r1.headers.get("x-routy-session-action")).toBe("initial");
    expect(r2.headers.get("x-routy-session-action")).toBe("retain");
    expect(r2.headers.get("x-routy-model")).toBe(r1.headers.get("x-routy-model"));
    await routingSettled(app, 2);
    await settled(app, 2);
    expect(app.routingMemory!.records.map((r) => [r.sessionId, r.apiFormat])).toEqual([
      ["anthropic-sess-1", "messages"],
      ["anthropic-sess-1", "messages"],
    ]);
    expect(app.memory!.records.every((r) => r.apiFormat === "messages")).toBe(true);
  });
});
