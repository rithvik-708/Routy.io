import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { completion, sendJson, sendSse, startMockUpstream, textStream, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, settled, startTestApp, type TestApp } from "../helpers/test-app.js";

let upstream: MockUpstream;
let app: TestApp;

beforeAll(async () => {
  upstream = await startMockUpstream();
  app = await startTestApp({ upstreamUrl: upstream.url, maxRetries: 2, timeoutMs: 300 });
});
afterAll(async () => {
  await app.close();
  await upstream.close();
});

const hello = { model: "nim-test", messages: [{ role: "user", content: "hi" }] };

describe("retries and timeouts", () => {
  it("retries transient failures for non-streaming requests and records the retry count", async () => {
    app.memory!.records.length = 0;
    upstream.requests.length = 0;
    upstream.setHandlers(
      (_r, res) => sendJson(res, 503, {}),
      (_r, res) => sendJson(res, 200, completion({})),
    );
    const res = await post(app, hello);
    expect(res.status).toBe(200);
    expect(upstream.requests).toHaveLength(2);
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "success", retries: 1 });
  });

  it("gives up after MAX_RETRIES (no infinite loops)", async () => {
    app.memory!.records.length = 0;
    upstream.requests.length = 0;
    upstream.setHandlers((_r, res) => sendJson(res, 503, {}));
    const res = await post(app, hello);
    expect(res.status).toBe(503);
    expect(upstream.requests).toHaveLength(3);
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ status: "error", retries: 2 });
  });

  it("does not retry non-transient errors", async () => {
    upstream.requests.length = 0;
    upstream.setHandlers((_r, res) => sendJson(res, 400, { error: { message: "bad" } }));
    expect((await post(app, hello)).status).toBe(400);
    expect(upstream.requests).toHaveLength(1);
  });

  it("never retries streaming requests", async () => {
    upstream.requests.length = 0;
    upstream.setHandlers(
      (_r, res) => sendJson(res, 503, {}),
      (_r, res) => sendSse(res, textStream()),
    );
    expect((await post(app, { ...hello, stream: true })).status).toBe(503);
    expect(upstream.requests).toHaveLength(1);
  });

  it("returns 504 when the provider times out (timeouts are not retried)", async () => {
    upstream.requests.length = 0;
    upstream.setHandlers(async () => {
      await new Promise((r) => setTimeout(r, 1_000));
    });
    const res = await post(app, hello);
    expect(res.status).toBe(504);
    expect((await res.json() as any).error.code).toBe("provider_timeout");
    expect(upstream.requests).toHaveLength(1);
  });
});
