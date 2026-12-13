import { afterEach, describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import type { RoutingConfigInput } from "../../../src/core/routing/routing.config.js";
import { chunk, holdUntilClosed, readSse, sendSse, sleep, startMockUpstream, textStream, type MockUpstream, type UpstreamHandler } from "../../helpers/mock-upstream.js";
import { post, routingSettled, settled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

// Issue #4 (R-04): no recovery from a stall after the stream starts.

const ROUTING: RoutingConfigInput = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
// A quarter second keeps the suite fast; stalled handlers hold the connection until the
// gateway gives up and closes it, instead of sleeping in real time (T-30).
const TIMEOUT_MS = 250;
const hi = [{ role: "user", content: "hi there" }];
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const agentTurn = (extra: Record<string, unknown> = {}) => ({
  model: "auto",
  stream: true,
  messages: [{ role: "user", content: "Fix the failing test in src/a.mjs" }],
  tools: TOOLS,
  ...extra,
});

/** Sends some output, then goes silent with the connection open (a mid-stream stall). */
const stallAfterOutput: UpstreamHandler = async (_r, res) => {
  await sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "partial" })], { end: false });
  await holdUntilClosed(res);
};
/** Sends 200 headers at once, then nothing. */
const stallAfterHeaders: UpstreamHandler = async (_r, res) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.flushHeaders();
  await holdUntilClosed(res);
};
/** Sends only the initial role chunk (no content, no tool call), then nothing. */
const stallAfterRoleChunk: UpstreamHandler = async (_r, res) => {
  await sendSse(res, [chunk({ role: "assistant", content: "" })], { end: false });
  await holdUntilClosed(res);
};
const ok: UpstreamHandler = (_r, res) => sendSse(res, textStream());

describe("stalled streams (issue #4)", () => {
  let upstream: MockUpstream | undefined;
  let app: TestApp | undefined;
  let store = new InMemorySessionStore();
  const start = async (routing: RoutingConfigInput = ROUTING) => {
    upstream = await startMockUpstream();
    store = new InMemorySessionStore();
    app = await startTestApp({ upstreamUrl: upstream.url, routing, timeoutMs: TIMEOUT_MS, sessionStore: store });
    return { upstream, app };
  };
  afterEach(async () => {
    await app?.close();
    await upstream?.close();
    app = undefined;
    upstream = undefined;
  });

  describe("keep-alives before the first data", () => {
    it("opens the response after the hold limit even while the upstream only sends keep-alives", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(async (_r, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        // Comments every 75 ms keep the 250 ms idle timer from firing, for about 1.1 s: past the 500 ms hold limit.
        for (let i = 0; i < 15; i++) {
          res.write(": PROCESSING\n\n");
          await sleep(75);
        }
        for (const ev of textStream()) res.write(`data: ${typeof ev === "string" ? ev : JSON.stringify(ev)}\n\n`);
        res.end();
      });
      const started = Date.now();
      const res = await post(app, { model: "nim-test", stream: true, messages: hi });
      // Headers come after about the hold limit (500 ms), not after the 1.1 s of keep-alives.
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS * 3);
      expect(res.status).toBe(200);
      const events = await readSse(res);
      expect(events.some((e: any) => typeof e?.choices?.[0]?.delta?.content === "string" && e.choices[0].delta.content.length > 0)).toBe(true);
      expect(events.at(-1)).toBe("[DONE]");
    });
  });

  describe("idle-chunk timeout", () => {
    it("ends a stream that stalls after output started: in-band error, no [DONE], upstream released", async () => {
      const { app, upstream } = await start();
      let upstreamClosed = false;
      upstream.setHandlers(async (r, res, raw) => {
        res.on("close", () => (upstreamClosed = true));
        await stallAfterOutput(r, res, raw);
      });
      const started = Date.now();
      const res = await post(app, { model: "nim-test", stream: true, messages: hi });
      expect(res.status).toBe(200);
      const events = await readSse(res);
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS * 3);
      expect(events.some((e: any) => e?.choices?.[0]?.delta?.content === "partial")).toBe(true);
      expect(events).not.toContain("[DONE]");
      expect(events.at(-1).error).toMatchObject({ code: "provider_timeout", type: "timeout_error", request_id: res.headers.get("x-request-id") });
      await settled(app);
      expect(app.memory!.records[0]).toMatchObject({ status: "error", errorCode: "provider_timeout", streaming: true, metadata: { stream: { outputStarted: true } } });
      await sleep(50);
      expect(upstreamClosed).toBe(true);
      expect(app.modelHealth.get("nim-test")).toMatchObject({ status: "degraded", lastErrorKind: "timeout" });
    });
  });

  describe("stalls before any output: still recoverable", () => {
    it("an explicit model gets a real 504 instead of a 200 with an in-band error", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(stallAfterHeaders);
      const res = await post(app, { model: "nim-test", stream: true, messages: hi });
      expect(res.status).toBe(504);
      expect(((await res.json()) as any).error.code).toBe("provider_timeout");
      await settled(app);
      expect(app.memory!.records[0]!.metadata["stream"]).toBeUndefined();
    });

    it.each([
      ["after 200 headers", stallAfterHeaders],
      ["after an empty role chunk", stallAfterRoleChunk],
    ])("automatic routing falls back to the next model when the upstream stalls %s", async (_name, stall) => {
      const { app, upstream } = await start();
      upstream.setHandlers(stall, ok);
      const res = await post(app, { model: "auto", stream: true, messages: hi });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-routy-model")).toBe("oai-test");
      const events = await readSse(res);
      expect(events.at(-1)).toBe("[DONE]");
      expect(events.every((e: any) => e === "[DONE]" || e.model === "oai-test")).toBe(true);
      expect(upstream.requests).toHaveLength(2);
      await routingSettled(app, 1);
      expect(app.routingMemory!.records[0]).toMatchObject({
        fallbackOccurred: true,
        executedModel: "oai-test",
        fallbackChain: [{ fromModel: "nim-test", toModel: "oai-test", errorCode: "provider_timeout", errorKind: "timeout" }],
      });
    });

    it("a normal stream is unaffected: the first data event is replayed to the client", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(ok);
      const res = await post(app, { model: "nim-test", stream: true, stream_options: { include_usage: true }, messages: hi });
      const events = await readSse(res);
      expect(events[0].choices[0].delta.role).toBe("assistant");
      expect(events.at(-1)).toBe("[DONE]");
      expect(events.some((e: any) => e?.usage)).toBe(true);
    });
  });

  describe("stalls after output started: recovery on the next turn", () => {
    const sess = (id: string) => ({ "x-routy-session-id": id });

    it("strict session: the turn after a mid-stream stall is forced onto another model, which then sticks", async () => {
      const { app, upstream } = await start();
      const strict = { routing: { session_affinity: "strict" } };
      upstream.setHandlers(ok);
      const r1 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-strict"));
      const m1 = r1.headers.get("x-routy-model")!;
      await readSse(r1);
      await routingSettled(app, 1);

      upstream.setHandlers(stallAfterOutput);
      const r2 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-strict"));
      expect(r2.headers.get("x-routy-model")).toBe(m1);
      expect((await readSse(r2)).at(-1).error.code).toBe("provider_timeout");
      await routingSettled(app, 2);
      expect(store.rows.get("stall-strict")!.recent.at(-1)).toMatchObject({ model: m1, ok: false, midStreamFailure: true });

      // The client retries the turn: it goes to another model.
      upstream.setHandlers(ok);
      const r3 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-strict"));
      expect(r3.headers.get("x-routy-session-action")).toBe("forced_switch");
      const m3 = r3.headers.get("x-routy-model")!;
      expect(m3).not.toBe(m1);
      expect((await readSse(r3)).at(-1)).toBe("[DONE]");
      await routingSettled(app, 3);
      expect(app.routingMemory!.records[2]!.sessionReason).toMatch(/^mid_stream_failure/);

      const r4 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-strict"));
      expect(r4.headers.get("x-routy-session-action")).toBe("retain");
      expect(r4.headers.get("x-routy-model")).toBe(m3);
      await readSse(r4);
    });

    it("adaptive session: does not switch back to the stalled model afterwards", async () => {
      const { app, upstream } = await start();
      upstream.setHandlers(ok);
      const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess("stall-adaptive"));
      const m1 = r1.headers.get("x-routy-model")!;
      await readSse(r1);
      await routingSettled(app, 1);
      upstream.setHandlers(stallAfterOutput);
      await readSse(await post(app, agentTurn(), TEST_KEY, undefined, sess("stall-adaptive")));
      await routingSettled(app, 2);
      upstream.setHandlers(ok);
      for (let i = 0; i < 6; i++) {
        const r = await post(app, agentTurn(), TEST_KEY, undefined, sess("stall-adaptive"));
        expect(r.headers.get("x-routy-model")).not.toBe(m1);
        await readSse(r);
        await routingSettled(app, i + 3);
      }
    });

    it("a client that disconnects mid-stream does not count as a model failure", async () => {
      const { app, upstream } = await start();
      const strict = { routing: { session_affinity: "strict" } };
      upstream.setHandlers(ok);
      const r1 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-disconnect"));
      const m1 = r1.headers.get("x-routy-model")!;
      await readSse(r1);
      await routingSettled(app, 1);

      upstream.setHandlers(stallAfterOutput);
      const ac = new AbortController();
      const r2 = await post(app, agentTurn(strict), TEST_KEY, ac.signal, sess("stall-disconnect"));
      const reader = r2.body!.getReader();
      await reader.read();
      ac.abort();
      await routingSettled(app, 2);
      await sleep(100);

      upstream.setHandlers(ok);
      const r3 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-disconnect"));
      expect(r3.headers.get("x-routy-session-action")).toBe("retain");
      expect(r3.headers.get("x-routy-model")).toBe(m1);
      await readSse(r3);
    });

    it("can be turned off with session.switching.switchOnMidStreamFailure = false", async () => {
      const { app, upstream } = await start({ ...ROUTING, session: { switching: { switchOnMidStreamFailure: false } } });
      const strict = { routing: { session_affinity: "strict" } };
      upstream.setHandlers(ok);
      const r1 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-off"));
      const m1 = r1.headers.get("x-routy-model")!;
      await readSse(r1);
      await routingSettled(app, 1);
      upstream.setHandlers(stallAfterOutput);
      await readSse(await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-off")));
      await routingSettled(app, 2);
      upstream.setHandlers(ok);
      const r3 = await post(app, agentTurn(strict), TEST_KEY, undefined, sess("stall-off"));
      expect(r3.headers.get("x-routy-session-action")).toBe("retain");
      expect(r3.headers.get("x-routy-model")).toBe(m1);
      await readSse(r3);
    });
  });
});
