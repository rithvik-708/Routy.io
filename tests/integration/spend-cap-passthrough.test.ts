import { afterEach, describe, expect, it } from "vitest";
import { SpendGuard } from "../../src/core/limits/spend-guard.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, startTestApp, type TestApp } from "../helpers/test-app.js";

const hi = [{ role: "user", content: "hi" }];
let up: MockUpstream | undefined;
let app: TestApp | undefined;

afterEach(async () => {
  await app?.close();
  await up?.close();
  app = undefined;
  up = undefined;
});

describe("daily spend cap (#141)", () => {
  it("returns 429 with a clear message once today's estimated spend reaches the cap", async () => {
    up = await startMockUpstream();
    // nim-test costs $1/M in and $2/M out: 1M + 0.5M tokens = $2 per request.
    up.setHandlers((_r, res) => sendJson(res, 200, completion({ usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 } })));
    const guard = new SpendGuard(3);
    app = await startTestApp({ upstreamUrl: up.url, spendGuard: guard });
    expect((await post(app, { model: "nim-test", messages: hi })).status).toBe(200);
    expect((await post(app, { model: "nim-test", messages: hi })).status).toBe(200);
    expect(guard.spent).toBeCloseTo(4, 9);
    const blocked = await post(app, { model: "nim-test", messages: hi });
    expect(blocked.status).toBe(429);
    const body = (await blocked.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("daily_spend_cap_reached");
    expect(body.error.message).toContain("ROUTY_DAILY_SPEND_CAP_USD = 3 USD");
    expect(body.error.message).toMatch(/resume at \d{4}-\d{2}-\d{2}T00:00:00/);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(up.requests).toHaveLength(2);
  });

  it("resets at midnight UTC, counts the startup seed, ignores unknown costs", () => {
    let t = Date.parse("2026-12-16T23:59:00Z");
    const g = new SpendGuard(5, () => t);
    g.seed(4);
    g.add(null);
    expect(() => g.assertUnderCap()).not.toThrow();
    g.add(1);
    expect(() => g.assertUnderCap()).toThrow(/daily spend cap/);
    t = Date.parse("2026-12-17T00:00:01Z");
    expect(g.spent).toBe(0);
    expect(() => g.assertUnderCap()).not.toThrow();
  });
});

describe("ROUTY_PASSTHROUGH kill switch (#141)", () => {
  it("executed model = requested model on every request; no routing, shadow or fallback", async () => {
    up = await startMockUpstream();
    up.setHandlers((_r, res) => sendJson(res, 200, completion({})));
    app = await startTestApp({
      upstreamUrl: up.url,
      passthrough: true,
      routing: { explicitModelMode: "shadow", shadowSampleRate: 1, safeDefaultModel: "nim-test" },
    });
    const cases: Array<[unknown, string]> = [
      [{ model: "nim-test", messages: hi }, "meta/test-model"],
      [{ model: "oai-test", messages: hi, routing: { mode: "shadow", strategy: "cheapest" } }, "gpt-test"],
      [{ model: "oai-test", messages: hi, routing: { fallback_models: ["nim-test"] } }, "gpt-test"],
      [{ model: "auto", messages: hi, routing: { strategy: "quality_first" } }, "meta/test-model"],
    ];
    for (const [body, upstreamModel] of cases) {
      const res = await post(app, body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(up.requests.at(-1)!.body.model).toBe(upstreamModel);
    }
    expect(app.routingMemory!.records).toHaveLength(0);
    const recs = app.memory!.records;
    expect(recs.map((r) => r.resolvedModel)).toEqual(["nim-test", "oai-test", "oai-test", "nim-test"]);
    expect(recs.every((r) => (r.metadata as { passthrough?: boolean }).passthrough === true)).toBe(true);
  });

  it("a failing model is not replaced by a fallback while passthrough is on", async () => {
    up = await startMockUpstream();
    up.setHandlers((_r, res) => sendJson(res, 500, { error: { message: "down" } }));
    app = await startTestApp({ upstreamUrl: up.url, passthrough: true });
    const res = await post(app, { model: "oai-test", messages: hi, routing: { fallback_models: ["nim-test"] } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(up.requests.every((r) => r.body.model === "gpt-test")).toBe(true);
  });
});
