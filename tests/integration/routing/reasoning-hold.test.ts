import { afterEach, describe, expect, it } from "vitest";
import type { RoutingConfigInput } from "../../../src/core/routing/routing.config.js";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import { chunk, holdUntilClosed, readSse, sendSse, sleep, startMockUpstream, textStream, toolCallStream, usageChunk, type MockUpstream, type UpstreamHandler } from "../../helpers/mock-upstream.js";
import { post, routingSettled, settled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

// R-40: on an agent turn that can still fall back, reasoning is held until the first content or
// tool call, so stalls and reasoning-only cut-offs in the reasoning phase fall back.

const ROUTING: RoutingConfigInput = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const TIMEOUT_MS = 250;
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const agentTurn = (extra: Record<string, unknown> = {}) => ({
  model: "auto",
  stream: true,
  messages: [{ role: "user", content: "Fix the failing test in src/a.mjs" }],
  tools: TOOLS,
  ...extra,
});
const reasoning = (text: string) => chunk({ reasoning_content: text });
const reasoningOf = (events: any[]) => events.map((e) => e?.choices?.[0]?.delta?.reasoning_content).filter((x) => typeof x === "string").join("");
const contentOf = (events: any[]) => events.map((e) => e?.choices?.[0]?.delta?.content).filter((x) => typeof x === "string").join("");

/** Reasoning only, then cut off at max_tokens (field test F9). */
const reasoningOnlyCutOff: UpstreamHandler = (_r, res) =>
  sendSse(res, [chunk({ role: "assistant", content: "" }), reasoning("first model thinking"), chunk({}, "length"), usageChunk(17_000, 16_384), "[DONE]"]);
/** Reasoning, then silence with the connection open (field test F5). */
const stallAfterReasoning: UpstreamHandler = async (_r, res) => {
  await sendSse(res, [chunk({ role: "assistant", content: "" }), reasoning("first model thinking")], { end: false });
  await holdUntilClosed(res);
};
/** Keeps reasoning (never silent long enough for the idle limit) until the gateway gives up. */
const endlessReasoning: UpstreamHandler = async (_r, res) => {
  await sendSse(res, [chunk({ role: "assistant", content: "" })], { end: false });
  let open = true;
  res.once("close", () => (open = false));
  while (open && !res.writableEnded) {
    res.write(`data: ${JSON.stringify(reasoning("more thinking "))}\n\n`);
    await sleep(40);
  }
};
const reasoningThenAnswer: UpstreamHandler = (_r, res) =>
  sendSse(res, [chunk({ role: "assistant", content: "" }), reasoning("let me "), reasoning("think"), chunk({ content: "Done." }), chunk({}, "stop"), usageChunk(10, 5), "[DONE]"]);
const ok: UpstreamHandler = (_r, res) => sendSse(res, textStream());

describe("reasoning is held until the first content or tool call (R-40)", () => {
  let upstream: MockUpstream | undefined;
  let app: TestApp | undefined;
  const start = async (routing: RoutingConfigInput = ROUTING) => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing, timeoutMs: TIMEOUT_MS, sessionStore: new InMemorySessionStore() });
    return { upstream, app };
  };
  afterEach(async () => {
    await app?.close();
    await upstream?.close();
    app = undefined;
    upstream = undefined;
  });

  it("falls back on a reasoning-only cut-off before responding; nothing of it reaches the client", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers(reasoningOnlyCutOff, ok);
    const res = await post(app, agentTurn());
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(upstream.requests).toHaveLength(2);
    expect(res.headers.get("x-routy-model")).toBe(upstream.requests[1]!.body.model === "gpt-test" ? "oai-test" : "nim-test");
    expect(reasoningOf(events)).not.toContain("first model thinking");
    expect(contentOf(events).length).toBeGreaterThan(0);
    await routingSettled(app);
    const rec = app.routingMemory!.records[0]!;
    expect(rec.fallbackChain).toMatchObject([{ errorCode: "length_truncation", errorKind: "length", discardedOutputTokens: 16_384 }]);
    expect(rec.inferenceStatus).toBe("success");
  });

  it("falls back when the upstream stalls after reasoning, before any content", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers(stallAfterReasoning, ok);
    const res = await post(app, agentTurn());
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(upstream.requests).toHaveLength(2);
    expect(reasoningOf(events)).not.toContain("first model thinking");
    expect(events.some((e: any) => e?.error)).toBe(false);
    await routingSettled(app);
    expect(app.routingMemory!.records[0]!.fallbackChain).toMatchObject([{ errorCode: "provider_timeout", errorKind: "timeout" }]);
  });

  it("abandons a reply that only reasons past fallback.reasoningHoldMs and tries the next model", async () => {
    const { app, upstream } = await start({ ...ROUTING, fallback: { reasoningHoldMs: 300 } });
    upstream.setHandlers(endlessReasoning, ok);
    const started = Date.now();
    const res = await post(app, agentTurn());
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(reasoningOf(events)).not.toContain("more thinking");
    expect(upstream.requests).toHaveLength(2);
    await routingSettled(app);
    expect(app.routingMemory!.records[0]!.fallbackChain).toMatchObject([{ errorCode: "provider_timeout" }]);
  });

  it("replays held reasoning, in order, once content arrives (one upstream call)", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers(reasoningThenAnswer);
    const events = await readSse(await post(app, agentTurn()));
    expect(upstream.requests).toHaveLength(1);
    expect(reasoningOf(events)).toBe("let me think");
    expect(contentOf(events)).toBe("Done.");
    const firstContent = events.findIndex((e: any) => e?.choices?.[0]?.delta?.content === "Done.");
    const lastReasoning = events.findLastIndex((e: any) => typeof e?.choices?.[0]?.delta?.reasoning_content === "string");
    expect(lastReasoning).toBeLessThan(firstContent);
  });

  it("commits at a tool call too, and passes the tool call through", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers((_r, res) => sendSse(res, [reasoning("look at the file"), ...toolCallStream()]));
    const events = await readSse(await post(app, agentTurn()));
    expect(upstream.requests).toHaveLength(1);
    expect(events.some((e: any) => e?.choices?.[0]?.delta?.tool_calls)).toBe(true);
    expect(reasoningOf(events)).toBe("look at the file");
  });

  it("does not hold reasoning when no other model can be tried: the reply streams as before", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers(stallAfterReasoning);
    // An explicit model has nowhere to fall back to.
    const res = await post(app, agentTurn({ model: "nim-test" }));
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(reasoningOf(events)).toContain("first model thinking");
    expect(events.some((e: any) => e?.error?.code === "provider_timeout")).toBe(true);
    expect(upstream.requests).toHaveLength(1);
  });

  it("does not hold reasoning on a request without tools", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers(stallAfterReasoning, ok);
    const events = await readSse(await post(app, agentTurn({ tools: undefined })));
    expect(reasoningOf(events)).toContain("first model thinking");
    expect(upstream.requests).toHaveLength(1);
  });

  it("fallback.reasoningHoldMs 0 restores the old behaviour (a reasoning-only cut-off reaches the client)", async () => {
    const { app, upstream } = await start({ ...ROUTING, fallback: { reasoningHoldMs: 0 } });
    upstream.setHandlers(reasoningOnlyCutOff, ok);
    const events = await readSse(await post(app, agentTurn()));
    expect(upstream.requests).toHaveLength(1);
    expect(events.map((e: any) => e?.choices?.[0]?.finish_reason).filter(Boolean)).toEqual(["length"]);
  });

  it("serves the held cut-off when every later attempt fails, with its own usage", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers(reasoningOnlyCutOff, (_r, res) => {
      res.writeHead(503).end();
    });
    const res = await post(app, agentTurn());
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(events.map((e: any) => e?.choices?.[0]?.finish_reason).filter(Boolean)).toEqual(["length"]);
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "success", finishReason: "length", usage: { outputTokens: 16_384 } });
  });

  it("reports a held attempt's own numbers when its error ends the request (no fallback)", async () => {
    const { app, upstream } = await start();
    // A client error is not fallback-eligible: the first (held) attempt's 400 is the answer.
    upstream.setHandlers((_r, res) => {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "context length exceeded" } }));
    }, ok);
    const res = await post(app, agentTurn());
    expect(res.status).toBe(400);
    expect(upstream.requests).toHaveLength(1);
    await settled(app);
    const rec = app.memory!.records[0]!;
    expect(rec).toMatchObject({ status: "error", upstreamStatus: 400, resolvedModel: "nim-test" });
    // The attempt's upstream time is reported, not wiped as if a later attempt had replaced it.
    expect(rec.generationMs).toEqual(expect.any(Number));
  });

  it("records the longest upstream gap of a stream (metadata.stream.maxUpstreamGapMs)", async () => {
    const { app, upstream } = await start();
    upstream.setHandlers((_r, res) => sendSse(res, [chunk({ content: "a" }), chunk({ content: "b" }), chunk({}, "stop"), "[DONE]"], { delayMs: 60 }));
    await readSse(await post(app, { model: "nim-test", stream: true, messages: [{ role: "user", content: "hi" }] }, TEST_KEY));
    await settled(app);
    const gap = (app.memory!.records[0]!.metadata["stream"] as { maxUpstreamGapMs?: number }).maxUpstreamGapMs;
    expect(gap).toBeGreaterThanOrEqual(40);
    expect(gap).toBeLessThan(TIMEOUT_MS);
  });
});
