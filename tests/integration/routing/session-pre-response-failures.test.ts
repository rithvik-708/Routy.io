import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

// R-48 through the gateway. A fresh app, so the session anchors on nim-test (NIM: per-model 429s).

const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const agentTurn = () => ({ model: "auto", messages: [{ role: "user", content: "Fix the failing test in src/a.mjs" }], tools: TOOLS });
const sess = (id: string) => ({ "x-routy-session-id": id });

describe("a per-model 429 with Retry-After holds the preferred model (R-48)", () => {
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

  it("later turns go elsewhere without calling it until the hold ends, and it stays preferred", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const r1 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hold-429"));
    expect(r1.headers.get("x-routy-model")).toBe("nim-test");

    upstream.setHandlers(
      (_r, res) => sendJson(res, 429, { error: { message: "rate limited" } }, { "retry-after": "30" }),
      (_r, res) => sendJson(res, 200, completion({ content: "from fallback" })),
    );
    const r2 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hold-429"));
    expect(r2.headers.get("x-routy-model")).toBe("oai-test");
    await routingSettled(app, 2);
    expect(app.routingMemory!.records[1]!.sessionReason).toMatch(/nim-test stays preferred \(first failure in the recent window, held for 30 s/);

    upstream.requests.length = 0;
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    const r3 = await post(app, agentTurn(), TEST_KEY, undefined, sess("hold-429"));
    // The held model is not called again (no wasted 429), and the session keeps it.
    expect(r3.headers.get("x-routy-model")).toBe("oai-test");
    expect(r3.headers.get("x-routy-session-action")).toBe("forced_switch");
    expect(upstream.requests).toHaveLength(1);
    await routingSettled(app, 3);
    expect(app.routingMemory!.records[2]!.sessionReason).toMatch(/^preferred_rate_limited: .*nim-test stays the preferred model/);
    expect(store.rows.get("hold-429")).toMatchObject({ currentModel: "nim-test", modelSwitches: 0, forcedSwitches: 0 });
  });
});
