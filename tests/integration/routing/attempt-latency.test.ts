import { afterEach, describe, expect, it } from "vitest";
import type { ModelConfigInput } from "../../../src/core/models/model.types.js";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import { completion, holdUntilClosed, readSse, sendJson, sendSse, sleep, startMockUpstream, toolCallStream, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, settled, startTestApp, TEST_KEY, TEST_MODELS, type TestApp } from "../../helpers/test-app.js";

// R-47: when the preferred model failed before responding and a fallback answered, the whole
// request time, the failed attempt's wait included, was recorded as the fallback model's turn
// latency (session and routing stats), and the model that failed kept a fast history.

const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
// nim-test stalls past its 1 s first-byte limit (the field test's 120 s, scaled down).
const MODELS: ModelConfigInput[] = TEST_MODELS.map((m) => (m.id === "nim-test" ? { ...m, timeouts: { firstByteMs: 1_000 } } : m));
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const agentTurn = (stream: boolean) => ({ model: "auto", stream, messages: [{ role: "user", content: "Fix the failing test in src/a.mjs" }], tools: TOOLS });

describe("a failed attempt's wait is not charged to the fallback model (R-47)", () => {
  let upstream: MockUpstream | undefined;
  let app: TestApp | undefined;
  const store = new InMemorySessionStore();
  afterEach(async () => {
    await app?.close();
    await upstream?.close();
    app = upstream = undefined;
  });
  const start = async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, models: MODELS, timeoutMs: 5_000, routing: ROUTING, sessionStore: store });
    return { upstream, app };
  };
  const routingModels = async (a: TestApp) =>
    ((await (await fetch(`${a.baseUrl}/v1/routing/models`, { headers: { authorization: `Bearer ${TEST_KEY}` } })).json()) as any).data as any[];

  it.each([
    ["streaming", true],
    ["non-streaming", false],
  ])("%s: the served model's turn and stats get its own time; the timeout stays with the model that timed out", async (_label, stream) => {
    const { app, upstream } = await start();
    upstream.setHandlers(
      (_r, res) => holdUntilClosed(res),
      async (_r, res) => {
        await sleep(50);
        if (stream) await sendSse(res, toolCallStream());
        else sendJson(res, 200, completion({ content: "done" }));
      },
    );
    const session = `ses_r47_${stream ? "s" : "n"}`;
    const res = await post(app, agentTurn(stream), TEST_KEY, undefined, { "x-opencode-session-id": session });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("oai-test");
    if (stream) await readSse(res);
    await settled(app);
    await routingSettled(app, 1);
    await app.sessions.flush();

    // The client waited for both attempts; the served attempt took only its own time.
    const rec = app.memory!.records[0]!;
    expect(rec.latencyMs).toBeGreaterThanOrEqual(950);
    expect(rec.generationMs!).toBeLessThan(900);
    if (stream) {
      expect(rec.timeToFirstTokenMs!).toBeGreaterThanOrEqual(950);
      expect(rec.attemptTtftMs!).toBeLessThan(900);
    }

    // The fallback step carries the failed attempt's own time.
    const step = app.routingMemory!.records[0]!.fallbackChain[0]!;
    expect(step).toMatchObject({ fromModel: "nim-test", errorCode: "provider_timeout" });
    expect(step.latencyMs!).toBeGreaterThanOrEqual(950);

    // Session: the turn is the served model's own time; the timeout is listed with its model.
    const turn = store.rows.get(session)!.recent.at(-1)!;
    expect(turn.model).toBe("oai-test");
    expect(turn.latencyMs).toBeLessThan(900);
    expect(turn.failedAttempts).toEqual([{ model: "nim-test", errorCode: "provider_timeout", errorKind: "timeout", latencyMs: step.latencyMs }]);
    expect(store.rows.get(session)!.totalLatencyMs).toBe(rec.latencyMs);

    // Routing stats: the fallback's p50 is near its own time; the timed-out model is slow.
    const models = await routingModels(app);
    const oai = models.find((m) => m.id === "oai-test").latency;
    const nim = models.find((m) => m.id === "nim-test").latency;
    expect(oai.p50_ms).toBeLessThan(900);
    expect(nim.p50_ms).toBeGreaterThanOrEqual(950);
    expect(nim.success_rate).toBe(0);
  });
});
