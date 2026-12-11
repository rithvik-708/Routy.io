import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import { chunk, completion, readSse, sendJson, sendSse, startMockUpstream, textStream, toolCallStream, usageChunk, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, settled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

// R-54 through the gateway: a replayed text-only tool call (report A, medium task, run 2) is
// served from a fallback when one is available, and recorded as a failed turn when it is not.

const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const TOOLS = [{ type: "function", function: { name: "edit", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const turn = (extra: Record<string, unknown> = {}) => ({ model: "auto", messages: [{ role: "user", content: "Implement intersect in src/geo.js" }], tools: TOOLS, ...extra });
const MARKUP = "<tool_call>edit<arg_key>path</arg_key><arg_value>src/geo.js</argarg_key></tool_call>";
const markupStream = () => [chunk({ role: "assistant", content: "" }), chunk({ content: "<tool_c" }), chunk({ content: MARKUP.slice(7) }), chunk({}, "stop"), usageChunk(900, 40)];

describe("a tool call returned as text (R-54)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  const store = new InMemorySessionStore();
  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: ROUTING, sessionStore: store });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });
  beforeEach(async () => {
    await routingSettled(app, 0);
    app.memory!.records.length = 0;
    app.routingMemory!.records.length = 0;
    upstream.requests.length = 0;
  });

  it("non-streaming: is discarded and served from the next model", async () => {
    upstream.setHandlers(
      (_r, res) => sendJson(res, 200, completion({ content: MARKUP, finish: "stop" })),
      (_r, res) => sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "c1", name: "edit", arguments: '{"path":"src/geo.js"}' }], finish: "tool_calls" })),
    );
    const res = await post(app, turn(), TEST_KEY, undefined, { "x-routy-session-id": "ttc-1" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.choices[0].message.tool_calls).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain("<tool_call>");
    await settled(app);
    await routingSettled(app, 1);
    const step = app.routingMemory!.records[0]!.fallbackChain[0]!;
    expect(step).toMatchObject({ fromModel: res.headers.get("x-routy-model") === "oai-test" ? "nim-test" : "oai-test", errorCode: "tool_call_as_text", errorKind: "tool_call_as_text" });
    expect(app.memory!.records[0]).toMatchObject({ status: "success", toolCallAsText: false, toolCallCount: 1 });
  });

  it("streaming: markup at the start of the reply is held, discarded and served from the next model; the client never sees it", async () => {
    upstream.setHandlers(
      (_r, res) => sendSse(res, markupStream()),
      (_r, res) => sendSse(res, toolCallStream()),
    );
    const res = await post(app, turn({ stream: true }), TEST_KEY, undefined, { "x-routy-session-id": "ttc-2" });
    expect(res.status).toBe(200);
    const frames = JSON.stringify(await readSse(res));
    expect(frames).not.toContain("arg_key");
    expect(frames).not.toContain("<tool_c");
    expect(frames).toContain("read_file");
    await routingSettled(app, 1);
    expect(app.routingMemory!.records[0]!.fallbackChain[0]).toMatchObject({ errorCode: "tool_call_as_text" });
  });

  it("streaming: ordinary text still starts streaming at its first delta", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, textStream()));
    const res = await post(app, turn({ stream: true }), TEST_KEY);
    expect(JSON.stringify(await readSse(res))).toContain("Hel");
    await routingSettled(app, 1);
    expect(app.routingMemory!.records[0]!.fallbackChain).toEqual([]);
  });

  it("without a model to fall back to, is served and recorded as a failed turn that counts in the model's quality", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: MARKUP, finish: "stop" })));
    const res = await post(app, { ...turn(), model: "nim-test" }, TEST_KEY, undefined, { "x-routy-session-id": "ttc-3" });
    expect(res.status).toBe(200);
    await settled(app);
    await app.sessions.flush();
    expect(app.memory!.records[0]).toMatchObject({ status: "success", toolCallAsText: true });
    expect(store.rows.get("ttc-3")!.recent.at(-1)).toMatchObject({ ok: false, errorCode: "tool_call_as_text" });
    expect(store.rows.get("ttc-3")!.errorCount).toBe(1);
    const models = ((await (await fetch(`${app.baseUrl}/v1/routing/models`, { headers: { authorization: `Bearer ${TEST_KEY}` } })).json()) as any).data as any[];
    expect(models.find((m) => m.id === "nim-test").truncation.tool_call_as_text).toBeGreaterThanOrEqual(1);
  });
});
