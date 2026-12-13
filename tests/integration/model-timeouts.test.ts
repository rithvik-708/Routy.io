import { afterEach, describe, expect, it } from "vitest";
import type { ModelConfigInput } from "../../src/core/models/model.types.js";
import { completion, holdUntilClosed, readSse, sendJson, sendSse, sleep, startMockUpstream, textStream, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_MODELS, type TestApp } from "../helpers/test-app.js";

// Issue #3 (R-03): one global upstream timeout for every model.
// Kept fast (T-30): the global limit is 100 ms, per-model limits their 1 s minimum, and a
// stalled upstream holds the connection until the gateway closes it instead of sleeping.

const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const withTimeouts = (id: string, timeouts: NonNullable<ModelConfigInput["timeouts"]>): ModelConfigInput[] =>
  TEST_MODELS.map((m) => (m.id === id ? { ...m, timeouts } : m));
const hi = [{ role: "user", content: "hi there" }];

describe("per-model upstream timeouts through the gateway", () => {
  let upstream: MockUpstream | undefined;
  let app: TestApp | undefined;
  const start = async (models: ModelConfigInput[], timeoutMs: number) => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, models, timeoutMs, routing: ROUTING });
    return { upstream, app };
  };
  afterEach(async () => {
    await app?.close();
    await upstream?.close();
    app = undefined;
    upstream = undefined;
  });

  it("a slow-starting model with a longer first-byte limit is served where the global limit would fail", async () => {
    const { app, upstream } = await start(withTimeouts("nim-test", { firstByteMs: 1_000 }), 100);
    upstream.setHandlers(async (_r, res) => {
      await sleep(200);
      await sendSse(res, textStream());
    });
    const res = await post(app, { model: "nim-test", stream: true, messages: hi });
    expect(res.status).toBe(200);
    expect((await readSse(res)).at(-1)).toBe("[DONE]");
  });

  it("other models keep the global limit", async () => {
    const { app, upstream } = await start(withTimeouts("nim-test", { firstByteMs: 1_000 }), 100);
    upstream.setHandlers((_r, res) => holdUntilClosed(res));
    const res = await post(app, { model: "oai-test", stream: true, messages: hi });
    expect(res.status).toBe(504);
    const body = (await res.json()) as any;
    expect(body.error).toMatchObject({ code: "provider_timeout", message: "The upstream provider did not start responding within 100 ms." });
  });

  it("a shorter first-byte limit fails fast, and automatic routing falls back to the next model", async () => {
    const { app, upstream } = await start(withTimeouts("nim-test", { firstByteMs: 1_000 }), 5_000);
    upstream.setHandlers(
      (_r, res) => holdUntilClosed(res),
      (_r, res) => sendSse(res, textStream()),
    );
    const started = Date.now();
    const res = await post(app, { model: "auto", stream: true, messages: hi });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("oai-test");
    await readSse(res);
    expect(Date.now() - started).toBeLessThan(2_000);
    await routingSettled(app, 1);
    expect(app.routingMemory!.records[0]!.fallbackChain).toEqual([
      { fromModel: "nim-test", toModel: "oai-test", errorCode: "provider_timeout", errorKind: "timeout", latencyMs: expect.any(Number) },
    ]);
    // R-47: the step carries the time the timed-out model took (its ~1 s first-byte limit).
    expect(app.routingMemory!.records[0]!.fallbackChain[0]!.latencyMs).toBeGreaterThanOrEqual(900);
  });

  it("non-streaming requests get at least the model's first-byte allowance", async () => {
    const { app, upstream } = await start(withTimeouts("nim-test", { firstByteMs: 1_000 }), 100);
    upstream.setHandlers(async (_r, res) => {
      await sleep(200);
      sendJson(res, 200, completion({ content: "done" }));
    });
    const res = await post(app, { model: "nim-test", messages: hi });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).choices[0].message.content).toBe("done");
  });
});
