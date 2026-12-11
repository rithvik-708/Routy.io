import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import type { SessionState } from "../../../src/core/sessions/session.types.js";
import { chunk, completion, readSse, sendJson, sendSse, sleep, startMockUpstream, textStream, toolCallStream, usageChunk, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const TOOLS = [
  { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
  { type: "function", function: { name: "run_tests", parameters: { type: "object", properties: {} } } },
];
const agentTurn = (extra: Record<string, unknown> = {}) => ({
  model: "auto",
  messages: [{ role: "user", content: "Fix the failing test in src/a.mjs" }],
  tools: TOOLS,
  ...extra,
});
const sess = (id: string) => ({ "x-routy-session-id": id });

class FlakyStore extends InMemorySessionStore {
  override readonly name = "flaky";
  fail = false;
  override async load(id: string): Promise<SessionState | null> {
    if (this.fail) throw new Error("db down");
    return super.load(id);
  }
}

describe("session-aware routing through the gateway", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  const store = new FlakyStore();

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: ROUTING, sessionStore: store });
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
    store.fail = false;
    for (const id of ["nim-test", "oai-test"]) app.modelHealth.recordSuccess(id);
  });

  it("requests without session metadata behave exactly as before (request-level)", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const res = await post(app, agentTurn());
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-session-id")).toBeNull();
    expect(res.headers.get("x-routy-session-action")).toBeNull();
    await routingSettled(app);
    expect(app.routingMemory!.records[0]).toMatchObject({ sessionId: null, sessionAction: null });
    expect(app.memory!.records[0]!.sessionId).toBeNull();
  });

  it("keeps the model across consecutive auto turns of one session", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const models: string[] = [];
    const actions: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await post(app, agentTurn(), TEST_KEY, undefined, sess("consecutive-1"));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-routy-session-id")).toBe("consecutive-1");
      models.push(res.headers.get("x-routy-model")!);
      actions.push(res.headers.get("x-routy-session-action")!);
    }
    expect(new Set(models).size).toBe(1);
    expect(actions).toEqual(["initial", "retain", "retain"]);
    await routingSettled(app, 3);
    const rows = app.routingMemory!.records;
    expect(rows.map((r) => r.sessionId)).toEqual(["consecutive-1", "consecutive-1", "consecutive-1"]);
    expect(rows[1]!.sessionReason).toMatch(/^(strategy_agrees|retain_hysteresis)/);
    expect(rows[2]!.sessionContext).toMatchObject({ currentModel: models[0], requestNumber: 3 });
    expect(app.memory!.records.every((r) => r.sessionId === "consecutive-1")).toBe(true);
    const s = store.rows.get("consecutive-1")!;
    expect(s).toMatchObject({ requestCount: 3, completedCount: 3, autoRequestCount: 3, currentModel: models[0], modelSwitches: 0 });
  });

  it("accepts routing.session_id and rejects malformed or misplaced session controls", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const ok = await post(app, agentTurn({ routing: { session_id: "body-session" } }));
    expect(ok.headers.get("x-routy-session-id")).toBe("body-session");

    const bad = await post(app, agentTurn({ routing: { session_id: "has spaces" } }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toMatchObject({ code: "invalid_session", param: "routing.session_id" });

    const badHeader = await post(app, agentTurn(), TEST_KEY, undefined, { "x-routy-session-id": "x".repeat(200) });
    expect(badHeader.status).toBe(400);

    const affinityExplicit = await post(app, { model: "nim-test", messages: [{ role: "user", content: "hi" }], routing: { session_affinity: "strict" } });
    expect(affinityExplicit.status).toBe(400);
    expect(((await affinityExplicit.json()) as any).error).toMatchObject({ code: "invalid_routing_control", param: "routing.session_affinity" });

    const badEnum = await post(app, agentTurn({ routing: { session_affinity: "sticky" } }));
    expect(badEnum.status).toBe(400);

    // A malformed client header is ignored: the request is served at request level.
    const quirky = await post(app, agentTurn(), TEST_KEY, undefined, { "x-opencode-session-id": "bad value!" });
    expect(quirky.status).toBe(200);
    expect(quirky.headers.get("x-routy-session-id")).toBeNull();
  });

  it("uses an allowlisted client header (x-opencode-session-id) as the session id", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const res = await post(app, agentTurn(), TEST_KEY, undefined, { "x-opencode-session-id": "ses_abc123" });
    expect(res.headers.get("x-routy-session-id")).toBe("ses_abc123");
    await routingSettled(app);
    expect(store.rows.get("ses_abc123")!.source).toBe("client_header:x-opencode-session-id");
  });

  it("engages session routing for an unmodified OpenCode 1.x client (x-session-affinity / X-Session-Id, R-38)", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    // OpenCode 1.18 sends both headers with the same value on every turn.
    const opencode1 = { "x-session-affinity": "ses_oc118", "X-Session-Id": "ses_oc118" };
    const first = await post(app, agentTurn(), TEST_KEY, undefined, opencode1);
    const second = await post(app, agentTurn(), TEST_KEY, undefined, opencode1);
    for (const res of [first, second]) expect(res.headers.get("x-routy-session-id")).toBe("ses_oc118");
    await routingSettled(app, 2);
    expect(store.rows.get("ses_oc118")!.source).toBe("client_header:x-session-affinity");
    expect(app.routingMemory!.records.map((r) => r.sessionId)).toEqual(["ses_oc118", "ses_oc118"]);

    // X-Session-Id alone is enough.
    const only = await post(app, agentTurn(), TEST_KEY, undefined, { "X-Session-Id": "ses_only_id" });
    expect(only.headers.get("x-routy-session-id")).toBe("ses_only_id");
    await routingSettled(app, 3);
    expect(store.rows.get("ses_only_id")!.source).toBe("client_header:x-session-id");
  });

  it("explicit-model requests keep their behaviour and are tracked in the session", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const res = await post(app, { model: "oai-test", messages: [{ role: "user", content: "hi" }] }, TEST_KEY, undefined, sess("explicit-1"));
    expect(res.headers.get("x-routy-model")).toBe("oai-test");
    expect(res.headers.get("x-routy-session-action")).toBe("no_affinity");
    await routingSettled(app);
    expect(app.routingMemory!.records).toHaveLength(0); // fixed mode writes no decision row
    expect(app.memory!.records[0]!.sessionId).toBe("explicit-1");
    expect(store.rows.get("explicit-1")).toMatchObject({ requestCount: 1, autoRequestCount: 0, currentModel: null });
  });

  it("a tool-less side request does not anchor the session (title-request pattern)", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Fix failing test" })));
    const title = await post(app, { model: "auto", messages: [{ role: "user", content: "Generate a title" }] }, TEST_KEY, undefined, sess("anchor-1"));
    expect(title.headers.get("x-routy-session-action")).toBe("no_anchor");
    const first = await post(app, agentTurn(), TEST_KEY, undefined, sess("anchor-1"));
    expect(first.headers.get("x-routy-session-action")).toBe("initial");
  });

  it("streaming and tool-call round trips continue the same session", async () => {
    upstream.setHandlers(
      (_r, res) => sendSse(res, toolCallStream()),
      (_r, res) => sendSse(res, textStream()),
    );
    const r1 = await post(app, agentTurn({ stream: true }), TEST_KEY, undefined, sess("stream-1"));
    expect(r1.headers.get("x-routy-session-id")).toBe("stream-1");
    const events = await readSse(r1);
    const call = events.flatMap((e: any) => e?.choices?.[0]?.delta?.tool_calls ?? [])[0];
    expect(call?.function?.name).toBe("read_file");
    const m1 = r1.headers.get("x-routy-model");

    const r2 = await post(
      app,
      agentTurn({
        stream: true,
        messages: [
          { role: "user", content: "Fix the failing test in src/a.mjs" },
          { role: "assistant", content: null, tool_calls: [{ id: call.id ?? "call_0", type: "function", function: { name: "read_file", arguments: '{"path":"src/a.mjs"}' } }] },
          { role: "tool", tool_call_id: call.id ?? "call_0", content: "export const a = 1" },
        ],
      }),
      TEST_KEY,
      undefined,
      sess("stream-1"),
    );
    expect(r2.headers.get("x-routy-session-action")).toBe("retain");
    expect(r2.headers.get("x-routy-model")).toBe(m1);
    await readSse(r2);
    await routingSettled(app, 2);
    expect(app.routingMemory!.records[1]!.taskPhase).toBe("code_analysis");
    expect(store.rows.get("stream-1")).toMatchObject({ requestCount: 2, completedCount: 2 });
    expect(store.rows.get("stream-1")!.toolCallCount).toBe(app.memory!.records[0]!.toolCallCount);
    expect(store.rows.get("stream-1")!.toolCallCount).toBeGreaterThan(0);
  });

  it("forces a switch when the preferred model becomes unhealthy", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess("health-1"));
    const preferred = r1.headers.get("x-routy-model")!;
    for (let i = 0; i < 3; i++) app.modelHealth.recordFailure(preferred, "unavailable");
    const r2 = await post(app, agentTurn(), TEST_KEY, undefined, sess("health-1"));
    expect(r2.headers.get("x-routy-session-action")).toBe("forced_switch");
    expect(r2.headers.get("x-routy-model")).not.toBe(preferred);
    await routingSettled(app, 2);
    expect(app.routingMemory!.records[1]!.sessionReason).toMatch(/^model_down/);
    expect(store.rows.get("health-1")).toMatchObject({ modelSwitches: 1, forcedSwitches: 1 });
  });

  it("adopts the executed model after a pre-response fallback", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess("fallback-1"));
    const preferred = r1.headers.get("x-routy-model")!;
    upstream.setHandlers(
      (_r, res) => sendJson(res, 503, { error: { message: "overloaded" } }),
      (_r, res) => sendJson(res, 200, completion({ content: "from fallback" })),
    );
    const r2 = await post(app, agentTurn(), TEST_KEY, undefined, sess("fallback-1"));
    expect(r2.status).toBe(200);
    const executed = r2.headers.get("x-routy-model")!;
    expect(executed).not.toBe(preferred);
    await routingSettled(app, 2);
    const s = store.rows.get("fallback-1")!;
    expect(s).toMatchObject({ currentModel: executed, forcedSwitches: 1, fallbackCount: 1 });
    expect(app.routingMemory!.records[1]).toMatchObject({ sessionAction: "forced_switch", fallbackOccurred: true });
  });

  // Regression (dev run 2026-12-07): the header said "retain" while the decision row said forced_switch.
  describe("x-routy-session-action reflects a pre-response fallback", () => {
    const rateLimited = (_r: unknown, res: Parameters<typeof sendJson>[0]) => sendJson(res, 429, { error: { message: "rate limited" } });

    it("rate-limit fallback (non-streaming): header and decision row both say forced_switch; one per-model 429 keeps the preferred model, a second adopts the fallback (R-48)", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hdr-429"));
      const preferred = r1.headers.get("x-routy-model")!;
      expect(r1.headers.get("x-routy-session-action")).toBe("initial");

      upstream.setHandlers(rateLimited, (_r, res) => sendJson(res, 200, completion({ content: "from fallback" })));
      const r2 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hdr-429"));
      expect(r2.status).toBe(200);
      const executed = r2.headers.get("x-routy-model")!;
      expect(executed).not.toBe(preferred);
      expect(r2.headers.get("x-routy-session-action")).toBe("forced_switch");
      await routingSettled(app, 2);
      expect(app.routingMemory!.records[1]).toMatchObject({ sessionAction: "forced_switch", fallbackOccurred: true, executedModel: executed });
      expect(app.routingMemory!.records[1]!.sessionReason).toMatch(/^fallback:provider_rate_limited: .*stays preferred \(first failure in the recent window\)/);
      // A single transient failure is no reason to change the session's model (R-48).
      expect(store.rows.get("hdr-429")).toMatchObject({ currentModel: preferred, forcedSwitches: 0, modelSwitches: 0, fallbackCount: 1 });

      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      const r3 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hdr-429"));
      expect(r3.headers.get("x-routy-model")).toBe(preferred);
      expect(r3.headers.get("x-routy-session-action")).toBe("retain");

      // A second 429 of the preferred model in the window: the fallback is adopted (one change).
      upstream.setHandlers(rateLimited, (_r, res) => sendJson(res, 200, completion({ content: "from fallback" })));
      const r4 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hdr-429"));
      expect(r4.headers.get("x-routy-model")).toBe(executed);
      await routingSettled(app, 4);
      expect(app.routingMemory!.records[3]!.sessionReason).toMatch(/is now preferred/);
      expect(store.rows.get("hdr-429")).toMatchObject({ currentModel: executed, forcedSwitches: 1, modelSwitches: 1, fallbackCount: 2 });

      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      const r5 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hdr-429"));
      expect(r5.headers.get("x-routy-model")).toBe(executed);
      expect(r5.headers.get("x-routy-session-action")).toBe("retain");
    });

    it("rate-limit fallback (streaming): SSE response headers say forced_switch", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, textStream()));
      const r1 = await post(app, agentTurn({ stream: true }), TEST_KEY, undefined, sess("hdr-429-sse"));
      const preferred = r1.headers.get("x-routy-model")!;
      await readSse(r1);

      upstream.setHandlers(rateLimited, (_r, res) => sendSse(res, textStream()));
      const r2 = await post(app, agentTurn({ stream: true }), TEST_KEY, undefined, sess("hdr-429-sse"));
      expect(r2.status).toBe(200);
      expect(r2.headers.get("x-routy-model")).not.toBe(preferred);
      expect(r2.headers.get("x-routy-session-action")).toBe("forced_switch");
      await readSse(r2);
      await routingSettled(app, 2);
      expect(app.routingMemory!.records[1]).toMatchObject({ sessionAction: "forced_switch", fallbackOccurred: true });
    });

    it("strict affinity (streaming): a fallback is reported as forced_switch", async () => {
      const strict = { stream: true, routing: { session_affinity: "strict" } };
      upstream.setHandlers((_r, res) => sendSse(res, textStream()));
      await readSse(await post(app, agentTurn(strict), TEST_KEY, undefined, sess("hdr-strict")));
      upstream.setHandlers(rateLimited, (_r, res) => sendSse(res, textStream()));
      const r2 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("hdr-strict"));
      expect(r2.headers.get("x-routy-session-action")).toBe("forced_switch");
      await readSse(r2);
      await routingSettled(app, 2);
      expect(app.routingMemory!.records[1]).toMatchObject({ sessionAction: "forced_switch" });
    });

    it("affinity disabled: a fallback leaves the header at no_affinity and adopts nothing", async () => {
      const off = { routing: { session_affinity: "disabled" } };
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      await post(app, agentTurn(off), TEST_KEY, undefined, sess("hdr-off"));
      upstream.setHandlers(rateLimited, (_r, res) => sendJson(res, 200, completion({ content: "from fallback" })));
      const r2 = await post(app, agentTurn(off), TEST_KEY, undefined, sess("hdr-off"));
      expect(r2.status).toBe(200);
      expect(r2.headers.get("x-routy-session-action")).toBe("no_affinity");
      await routingSettled(app, 2);
      expect(app.routingMemory!.records[1]).toMatchObject({ sessionAction: "no_affinity", fallbackOccurred: true });
      expect(store.rows.get("hdr-off")).toMatchObject({ forcedSwitches: 0 });
    });

    it("a tool-less side request before the anchor stays no_anchor even after a fallback", async () => {
      upstream.setHandlers(rateLimited, (_r, res) => sendJson(res, 200, completion({ content: "A title" })));
      const title = await post(app, { model: "auto", messages: [{ role: "user", content: "Generate a title" }] }, TEST_KEY, undefined, sess("hdr-anchor"));
      expect(title.status).toBe(200);
      expect(title.headers.get("x-routy-session-action")).toBe("no_anchor");
      await routingSettled(app, 1);
      expect(store.rows.get("hdr-anchor")).toMatchObject({ currentModel: null, forcedSwitches: 0 });
    });
  });

  // v2 holdout (2026-12-07): reasoning models spent the whole max_tokens budget thinking and
  // were cut off with no tool call; the session kept the same model on the next turn.
  describe("cut off at max_tokens (finish_reason=length)", () => {
    /**
     * Reasoning deltas, some visible text, then a cut-off with no tool call (what minimax did
     * on h04, after it had started answering). The text commits the response, so the cut-off
     * reaches the client; a reasoning-only cut-off falls back before responding (R-40).
     */
    const truncatedStream = (): Array<object | string> => [
      chunk({ role: "assistant", content: "" }),
      chunk({ reasoning_content: "Let me think about the glob rules" }),
      chunk({ reasoning_content: " step by step..." }),
      chunk({ content: "The glob rules are" }),
      chunk({}, "length"),
      { ...usageChunk(100, 16_384), usage: { prompt_tokens: 100, completion_tokens: 16_384, total_tokens: 16_484, completion_tokens_details: { reasoning_tokens: 16_300 } } },
      "[DONE]",
    ];
    const cutOff = (_r: unknown, res: Parameters<typeof sendSse>[0]) => sendSse(res, truncatedStream());
    const ok = (_r: unknown, res: Parameters<typeof sendSse>[0]) => sendSse(res, textStream());

    it("passes the cut-off stream through unchanged, records it, and forces a switch on the next turn", async () => {
      upstream.setHandlers(cutOff);
      const r1 = await post(app, agentTurn({ stream: true }), TEST_KEY, undefined, sess("trunc-1"));
      const m1 = r1.headers.get("x-routy-model")!;
      const events = await readSse(r1);
      expect(events.flatMap((e: any) => (e?.choices?.[0]?.delta?.reasoning_content ? [e.choices[0].delta.reasoning_content] : [])).join("")).toBe("Let me think about the glob rules step by step...");
      expect(events.map((e: any) => e?.choices?.[0]?.finish_reason).filter(Boolean)).toEqual(["length"]);
      expect(events.at(-1)).toBe("[DONE]");
      await routingSettled(app, 1);
      expect(app.memory!.records[0]).toMatchObject({ finishReason: "length", status: "success" });
      expect(store.rows.get("trunc-1")!.recent[0]).toMatchObject({ model: m1, truncated: true });

      upstream.setHandlers(ok);
      const r2 = await post(app, agentTurn({ stream: true }), TEST_KEY, undefined, sess("trunc-1"));
      expect(r2.headers.get("x-routy-session-action")).toBe("forced_switch");
      expect(r2.headers.get("x-routy-model")).not.toBe(m1);
      await readSse(r2);
      await routingSettled(app, 2);
      expect(app.routingMemory!.records[1]!.sessionReason).toMatch(/^length_truncation/);
      expect(store.rows.get("trunc-1")).toMatchObject({ modelSwitches: 1, forcedSwitches: 1 });
    });

    it("strict affinity also switches (forced_switch), and does not switch back afterwards", async () => {
      const strict = { stream: true, routing: { session_affinity: "strict" } };
      upstream.setHandlers(cutOff);
      const r1 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("trunc-strict"));
      const m1 = r1.headers.get("x-routy-model")!;
      await readSse(r1);
      await routingSettled(app, 1);
      upstream.setHandlers(ok);
      const actions: string[] = [];
      const models: string[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("trunc-strict"));
        actions.push(r.headers.get("x-routy-session-action")!);
        models.push(r.headers.get("x-routy-model")!);
        await readSse(r);
        await routingSettled(app, i + 2);
      }
      expect(actions).toEqual(["forced_switch", "retain", "retain", "retain", "retain"]);
      expect(new Set(models)).toEqual(new Set([models[0]]));
      expect(models[0]).not.toBe(m1);
    });

    it("adaptive does not switch back to the model that was cut off, even past dwell and cooldown", async () => {
      upstream.setHandlers(cutOff);
      const r1 = await post(app, agentTurn({ stream: true }), TEST_KEY, undefined, sess("trunc-adaptive"));
      const m1 = r1.headers.get("x-routy-model")!;
      await readSse(r1);
      await routingSettled(app, 1);
      upstream.setHandlers(ok);
      const models: string[] = [];
      for (let i = 0; i < 6; i++) {
        const r = await post(app, agentTurn({ stream: true }), TEST_KEY, undefined, sess("trunc-adaptive"));
        models.push(r.headers.get("x-routy-model")!);
        await readSse(r);
        await routingSettled(app, i + 2);
      }
      expect(models.every((m) => m !== m1)).toBe(true);
    });

    it("a cut-off that still carried tool calls does not switch", async () => {
      upstream.setHandlers((_r, res) =>
        sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"a"}' }], finish: "length" })),
      );
      const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess("trunc-tools"));
      await routingSettled(app, 1);
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      const r2 = await post(app, agentTurn(), TEST_KEY, undefined, sess("trunc-tools"));
      expect(r2.headers.get("x-routy-session-action")).toBe("retain");
      expect(r2.headers.get("x-routy-model")).toBe(r1.headers.get("x-routy-model"));
    });

    it("a cut-off side request (no tools, e.g. title generation) does not switch the session", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess("trunc-side"));
      await routingSettled(app, 1);
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Fix fail", finish: "length" })));
      await post(app, { model: "auto", max_tokens: 3, messages: [{ role: "user", content: "Generate a title" }] }, TEST_KEY, undefined, sess("trunc-side"));
      await routingSettled(app, 2);
      expect(store.rows.get("trunc-side")!.recent.at(-1)!.truncated).toBeUndefined();
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      const r3 = await post(app, agentTurn(), TEST_KEY, undefined, sess("trunc-side"));
      expect(r3.headers.get("x-routy-session-action")).toBe("retain");
      expect(r3.headers.get("x-routy-model")).toBe(r1.headers.get("x-routy-model"));
    });

    it("explicit-model requests are never switched after a cut-off", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "", finish: "length" })));
      const fixed = { model: "nim-test", messages: [{ role: "user", content: "Fix it" }], tools: TOOLS };
      await post(app, fixed, TEST_KEY, undefined, sess("trunc-fixed"));
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
      const r2 = await post(app, fixed, TEST_KEY, undefined, sess("trunc-fixed"));
      expect(r2.headers.get("x-routy-model")).toBe("nim-test");
      expect(r2.headers.get("x-routy-session-action")).toBe("no_affinity");
    });

    it("affinity disabled: a cut-off does not trigger a session switch", async () => {
      // Streaming: a non-streaming cut-off would be replaced by the pre-response truncation fallback.
      // The model itself may still change: request-level routing learns from cut-off rates (issue #2),
      // and earlier tests in this file fed this app's stats. Only the session mechanism is under test.
      const disabled = { stream: true, routing: { session_affinity: "disabled" } };
      upstream.setHandlers(cutOff);
      await readSse(await post(app, agentTurn(disabled), TEST_KEY, undefined, sess("trunc-disabled")));
      await routingSettled(app, 1);
      upstream.setHandlers(ok);
      const r2 = await post(app, agentTurn(disabled), TEST_KEY, undefined, sess("trunc-disabled"));
      await readSse(r2);
      expect(r2.headers.get("x-routy-session-action")).toBe("no_affinity");
      await routingSettled(app, 2);
      expect(app.routingMemory!.records[1]!.sessionReason ?? "").not.toMatch(/length_truncation/);
      expect(store.rows.get("trunc-disabled")).toMatchObject({ forcedSwitches: 0, modelSwitches: 0 });
    });
  });

  it("serializes concurrent requests of one session: one initial pick, the rest retain", async () => {
    upstream.setHandlers(async (_r, res) => {
      await sleep(20);
      sendJson(res, 200, completion({ content: "ok" }));
    });
    const results = await Promise.all(Array.from({ length: 20 }, () => post(app, agentTurn(), TEST_KEY, undefined, sess("concurrent-1"))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const actions = results.map((r) => r.headers.get("x-routy-session-action"));
    expect(actions.filter((a) => a === "initial")).toHaveLength(1);
    expect(actions.filter((a) => a === "retain")).toHaveLength(19);
    expect(new Set(results.map((r) => r.headers.get("x-routy-model"))).size).toBe(1);
    await routingSettled(app, 20);
    expect(store.rows.get("concurrent-1")).toMatchObject({ requestCount: 20, completedCount: 20, modelSwitches: 0 });
  });

  it("falls back to request-level routing when the session store is unavailable", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    store.fail = true;
    const res = await post(app, agentTurn(), TEST_KEY, undefined, sess("never-seen-before"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-session-action")).toBe("unavailable");
    await routingSettled(app);
    expect(app.routingMemory!.records[0]).toMatchObject({ sessionId: "never-seen-before", sessionAction: "unavailable", inferenceStatus: "success" });
  });

  it("never forwards routing or session fields to the provider and never stores prompt text", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    await post(app, agentTurn({ routing: { session_id: "private-1", session_affinity: "strict", session_metadata: { team: "core" } }, messages: [{ role: "user", content: "TOP SECRET PROMPT" }] }));
    expect(upstream.requests[0]!.body.routing).toBeUndefined();
    expect(JSON.stringify(upstream.requests[0]!.headers)).not.toMatch(/routy-session/);
    await routingSettled(app);
    expect(JSON.stringify(store.rows.get("private-1"))).not.toMatch(/TOP SECRET/);
    expect(JSON.stringify(app.routingMemory!.records[0])).not.toMatch(/TOP SECRET/);
    expect(store.rows.get("private-1")).toMatchObject({ affinityMode: "strict", taskMetadata: { team: "core" } });
  });

  it("terminates a session via DELETE /v1/routing/sessions/:id", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    await post(app, agentTurn(), TEST_KEY, undefined, sess("terminate-1"));
    await routingSettled(app);
    const del = await fetch(`${app.baseUrl}/v1/routing/sessions/terminate-1`, { method: "DELETE", headers: { authorization: `Bearer ${TEST_KEY}` } });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ id: "terminate-1", status: "terminated", end_reason: "client_terminated" });
    const missing = await fetch(`${app.baseUrl}/v1/routing/sessions/nope`, { method: "DELETE", headers: { authorization: `Bearer ${TEST_KEY}` } });
    expect(missing.status).toBe(404);
    const unauth = await fetch(`${app.baseUrl}/v1/routing/sessions/terminate-1`, { method: "DELETE" });
    expect(unauth.status).toBe(401);
  });
});
