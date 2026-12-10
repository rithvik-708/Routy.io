import { afterEach, describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import type { RoutingConfigInput } from "../../../src/core/routing/routing.config.js";
import { chunk, completion, readSse, sendJson, sendSse, startMockUpstream, usageChunk, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

// Issue #2 (R-02): the router never learned from replies cut off at max_tokens.

const ROUTING: RoutingConfigInput = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const TOOLS = [
  { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
  { type: "function", function: { name: "run_tests", parameters: { type: "object", properties: {} } } },
];
const agentTurn = (extra: Record<string, unknown> = {}) => ({
  model: "auto",
  max_tokens: 4096,
  messages: [{ role: "user", content: "Fix the failing test in src/a.mjs" }],
  tools: TOOLS,
  ...extra,
});

type Res = Parameters<typeof sendJson>[0];
const cutOffJson = (_r: unknown, res: Res) =>
  sendJson(res, 200, completion({ content: "", finish: "length", usage: { prompt_tokens: 100, completion_tokens: 4096 } }));
const okJson = (_r: unknown, res: Res) => sendJson(res, 200, completion({ content: "fixed it" }));
/** Reasoning only, then cut off: held and discarded before responding when another model can try (R-40). */
const cutOffSse = (_r: unknown, res: Res) =>
  sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ reasoning_content: "thinking..." }), chunk({}, "length"), usageChunk(100, 4096), "[DONE]"]);
/** Cut off after visible text: the text already reached the client, so it cannot fall back. */
const cutOffAfterTextSse = (_r: unknown, res: Res) =>
  sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ reasoning_content: "thinking..." }), chunk({ content: "Here is" }), chunk({}, "length"), usageChunk(100, 4096), "[DONE]"]);

describe("truncation-aware routing (issue #2)", () => {
  let upstream: MockUpstream | undefined;
  let app: TestApp | undefined;
  let store = new InMemorySessionStore();

  const start = async (routing: RoutingConfigInput = ROUTING) => {
    upstream = await startMockUpstream();
    store = new InMemorySessionStore();
    app = await startTestApp({ upstreamUrl: upstream.url, routing, sessionStore: store });
    return { upstream, app };
  };
  afterEach(async () => {
    await app?.close();
    await upstream?.close();
    app = undefined;
    upstream = undefined;
  });

  /** The model automatic routing picks first for the agent turn (discovered, not assumed). */
  const firstChoice = async (a: TestApp, u: MockUpstream) => {
    u.setHandlers(okJson);
    const r = await post(a, agentTurn());
    await routingSettled(a, 1);
    a.memory!.records.length = 0;
    a.routingMemory!.records.length = 0;
    u.requests.length = 0;
    return r.headers.get("x-routy-model")!;
  };

  describe("pre-response fallback on a cut-off reply (non-streaming)", () => {
    it("discards the cut-off reply and serves the next ranked model, keeping the client's max_tokens", async () => {
      const { app, upstream } = await start();
      const first = await firstChoice(app, upstream);
      upstream.setHandlers(cutOffJson, okJson);
      const res = await post(app, agentTurn());
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.choices[0].message.content).toBe("fixed it");
      expect(body.choices[0].finish_reason).toBe("stop");
      const served = res.headers.get("x-routy-model")!;
      expect(served).not.toBe(first);

      expect(upstream.requests).toHaveLength(2);
      // Routy never raises the token limit: both attempts carry what the client sent.
      for (const r of upstream.requests) {
        const b = r.body as Record<string, unknown>;
        expect(b["max_tokens"] ?? b["max_completion_tokens"]).toBe(4096);
      }

      await routingSettled(app, 1);
      expect(app.routingMemory!.records[0]).toMatchObject({
        fallbackOccurred: true,
        fallbackChain: [
          { fromModel: first, toModel: served, errorCode: "length_truncation", errorKind: "length", discardedInputTokens: 100, discardedOutputTokens: 4096 },
        ],
      });
      expect(app.memory!.records[0]).toMatchObject({ resolvedModel: served, finishReason: "stop", requestHadTools: true, status: "success" });
      // The served model's numbers are its own, not the discarded reply's.
      expect(app.memory!.records[0]!.usage.outputTokens).not.toBe(4096);

      // The discarded reply counts towards the cut-off rate, not against reliability.
      const stats = app.routingStats.snapshot().models.get(first)!;
      expect(stats.truncation).toEqual({ sampleCount: 2, truncatedCount: 1, rate: 0.5 });
      expect(stats.successRate).toBe(1);
    });

    it("serves the last model's reply as is when every attempt is cut off", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(cutOffJson);
      const res = await post(app, agentTurn());
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).choices[0].finish_reason).toBe("length");
      expect(upstream.requests).toHaveLength(2); // maxAttempts = 1: one extra model
      await routingSettled(app, 1);
      expect(app.routingMemory!.records[0]!.fallbackChain).toHaveLength(1);
    });

    it("serves the discarded cut-off reply when the next model fails, rather than the error", async () => {
      const { app, upstream } = await start();
      const first = await firstChoice(app, upstream);
      upstream.setHandlers(cutOffJson, (_r, res) => sendJson(res, 400, { error: { message: "bad request", type: "invalid_request_error" } }));
      const res = await post(app, agentTurn());
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).choices[0].finish_reason).toBe("length");
      expect(res.headers.get("x-routy-model")).toBe(first);
      expect(upstream.requests).toHaveLength(2);
      await routingSettled(app, 1);
      expect(app.memory!.records[0]).toMatchObject({ resolvedModel: first, status: "success", finishReason: "length" });
      expect(app.memory!.records[0]!.usage.outputTokens).toBe(4096);
    });

    it("does not fall back for a streaming reply whose text already reached the client", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(cutOffAfterTextSse);
      const res = await post(app, agentTurn({ stream: true }));
      const events = await readSse(res);
      expect(events.map((e: any) => e?.choices?.[0]?.finish_reason).filter(Boolean)).toEqual(["length"]);
      expect(upstream.requests).toHaveLength(1);
      await routingSettled(app, 1);
      expect(app.routingMemory!.records[0]!.fallbackChain).toEqual([]);
    });

    it("never switches an explicitly requested model", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(cutOffJson, okJson);
      const res = await post(app, agentTurn({ model: "nim-test" }));
      expect(res.headers.get("x-routy-model")).toBe("nim-test");
      expect(((await res.json()) as any).choices[0].finish_reason).toBe("length");
      expect(upstream.requests).toHaveLength(1);
    });

    it("ignores side requests without tools (a short max_tokens is what they asked for)", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Fix fail", finish: "length" })), okJson);
      const res = await post(app, { model: "auto", max_tokens: 3, messages: [{ role: "user", content: "Generate a title" }] });
      expect(((await res.json()) as any).choices[0].finish_reason).toBe("length");
      expect(upstream.requests).toHaveLength(1);
      await routingSettled(app, 1);
      expect(app.memory!.records[0]!.requestHadTools).toBe(false);
    });

    it("ignores a cut-off reply that still returned tool calls", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(
        (_r, res) => sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"a"}' }], finish: "length" })),
        okJson,
      );
      const res = await post(app, agentTurn());
      expect(((await res.json()) as any).choices[0].message.tool_calls).toHaveLength(1);
      expect(upstream.requests).toHaveLength(1);
    });

    it("can be turned off with fallback.onTruncation = false", async () => {
      const { app, upstream } = await start({ ...ROUTING, fallback: { onTruncation: false } });
      upstream.setHandlers(cutOffJson, okJson);
      const res = await post(app, agentTurn());
      expect(((await res.json()) as any).choices[0].finish_reason).toBe("length");
      expect(upstream.requests).toHaveLength(1);
    });

    it("in a session: reported as forced_switch, and the session does not return to the cut-off model", async () => {
      const { app, upstream } = await start();
      const sess = { "x-routy-session-id": "trunc-fallback-1" };
      upstream.setHandlers(okJson);
      const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess);
      const m1 = r1.headers.get("x-routy-model")!;
      await routingSettled(app, 1);

      upstream.setHandlers(cutOffJson, okJson);
      const r2 = await post(app, agentTurn(), TEST_KEY, undefined, sess);
      expect(r2.headers.get("x-routy-model")).not.toBe(m1);
      expect(r2.headers.get("x-routy-session-action")).toBe("forced_switch");
      await routingSettled(app, 2);
      expect(app.routingMemory!.records[1]!.sessionReason).toMatch(/^fallback:length_truncation: preferred model reply was cut off/);
      expect(store.rows.get("trunc-fallback-1")!.recent.at(-1)).toMatchObject({ cutOffDiscarded: [m1] });

      upstream.setHandlers(okJson);
      for (let i = 0; i < 6; i++) {
        const r = await post(app, agentTurn(), TEST_KEY, undefined, sess);
        expect(r.headers.get("x-routy-model")).not.toBe(m1);
        await routingSettled(app, i + 3);
      }
    });
  });

  describe("quality scoring learns the cut-off rate", () => {
    const LEARNING: RoutingConfigInput = { ...ROUTING, stats: { minSamples: 2 } };

    it("moves traffic away from a model whose agent turns keep getting cut off", async () => {
      const { app, upstream } = await start(LEARNING);
      const first = await firstChoice(app, upstream);
      // A streaming cut-off after visible text is served as is (no fallback); the router can only learn from it.
      upstream.setHandlers(cutOffAfterTextSse);
      const r = await post(app, agentTurn({ stream: true }));
      expect(r.headers.get("x-routy-model")).toBe(first);
      await readSse(r);
      await routingSettled(app, 1);
      app.routingMemory!.records.length = 0;

      upstream.setHandlers(okJson);
      const res = await post(app, agentTurn());
      expect(res.headers.get("x-routy-model")).not.toBe(first);
      await routingSettled(app, 1);
      const rec = app.routingMemory!.records[0]!;
      const ev = rec.candidates.find((c) => c.modelId === first)!;
      // 1 cut-off out of 2 agent turns in this category (the first one succeeded).
      expect(ev).toMatchObject({ truncationRate: 0.5, truncationSampleCount: 2, truncationScope: "category" });
      expect(ev.qualityScore).toBeCloseTo(ev.qualityRawScore! * 0.5, 2);
      expect(rec.reasons.some((r) => r.includes("cut off at the token limit"))).toBe(true);
    });

    it("leaves routing unchanged when quality.truncationAdjustment is disabled", async () => {
      const { app, upstream } = await start({ ...LEARNING, quality: { truncationAdjustment: { enabled: false } } });
      const first = await firstChoice(app, upstream);
      upstream.setHandlers(cutOffAfterTextSse);
      for (let i = 0; i < 2; i++) await readSse(await post(app, agentTurn({ stream: true })));
      await routingSettled(app, 2);
      app.routingMemory!.records.length = 0;
      upstream.setHandlers(okJson);
      const res = await post(app, agentTurn({ stream: false }));
      // The non-streaming request is fine (ok reply): no fallback, no adjustment.
      expect(res.headers.get("x-routy-model")).toBe(first);
      await routingSettled(app, 1);
      expect(app.routingMemory!.records[0]!.candidates.every((c) => c.truncationRate === undefined)).toBe(true);
    });

    it("needs stats.minSamples agent turns before adjusting anything", async () => {
      const { app, upstream } = await start({ ...ROUTING, stats: { minSamples: 50 } });
      const first = await firstChoice(app, upstream);
      upstream.setHandlers(cutOffAfterTextSse);
      for (let i = 0; i < 3; i++) await readSse(await post(app, agentTurn({ stream: true })));
      await routingSettled(app, 3);
      upstream.setHandlers(okJson);
      expect((await post(app, agentTurn())).headers.get("x-routy-model")).toBe(first);
    });
  });
});
