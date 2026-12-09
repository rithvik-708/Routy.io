import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "../../src/config/env.js";
import { chunk, readSse, sendSse, startMockUpstream, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, startTestApp, type TestApp } from "../helpers/test-app.js";

const hello = { model: "nim-test", messages: [{ role: "user", content: "hi" }] };

describe("graceful shutdown (R-22)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  let release: () => void;
  beforeEach(async () => {
    upstream = await startMockUpstream();
    const held = new Promise<void>((r) => (release = r));
    // Some output, then the stream stays open until the test releases it.
    upstream.setHandlers(async (_r, res) => {
      await sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "partial" })], { end: false });
      await held;
      res.end();
    });
    app = await startTestApp({ upstreamUrl: upstream.url, timeoutMs: 10_000 });
  });
  afterEach(async () => {
    release();
    await upstream.close();
  });

  it("ends an in-flight stream with an in-band error event, and close() completes", async () => {
    const res = await post(app, { ...hello, stream: true });
    expect(res.status).toBe(200);
    const body = readSse(res);
    const closed = app.close(); // waits for the stream: it would wait for ever without abortInFlight
    app.abortInFlight();
    const events = await body;
    await closed;
    expect(events[events.length - 1]).toMatchObject({ error: { code: "server_shutting_down", type: "service_unavailable_error" } });
    expect(events).not.toContain("[DONE]");
    expect(events.some((e) => e !== "[DONE]" && e.choices?.[0]?.delta?.content === "partial")).toBe(true);
    // Recorded as a server-side end, not a client disconnect; flushed by close().
    expect(app.memory!.records[0]).toMatchObject({ status: "error", errorCode: "server_shutting_down", clientDisconnected: false });
  });

  it("ends a non-streaming request with a 503", async () => {
    upstream.setHandlers(() => new Promise(() => {})); // never answers
    const pending = post(app, hello);
    await new Promise((r) => setTimeout(r, 50));
    app.abortInFlight();
    const res = await pending;
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("server_shutting_down");
    await app.close();
  });
});

describe("shutdown settings (R-22)", () => {
  const base = { ROUTY_API_KEY: "routy-test-key-0123456789", TELEMETRY_SINK: "log" };
  it("defaults to a 15 s drain inside a 25 s deadline", () => {
    expect(loadEnv(base)).toMatchObject({ SHUTDOWN_DRAIN_MS: 15_000, SHUTDOWN_TIMEOUT_MS: 25_000 });
  });
  it("rejects a drain that does not end before the deadline", () => {
    expect(() => loadEnv({ ...base, SHUTDOWN_DRAIN_MS: "30000", SHUTDOWN_TIMEOUT_MS: "25000" })).toThrow(/SHUTDOWN_DRAIN_MS/);
  });
  it("rejects a deadline that leaves less than 3 s after the drain for the flush", () => {
    expect(() => loadEnv({ ...base, SHUTDOWN_DRAIN_MS: "24000", SHUTDOWN_TIMEOUT_MS: "25000" })).toThrow(/SHUTDOWN_DRAIN_MS \+ 3000/);
    expect(loadEnv({ ...base, SHUTDOWN_DRAIN_MS: "22000", SHUTDOWN_TIMEOUT_MS: "25000" })).toMatchObject({ SHUTDOWN_DRAIN_MS: 22_000 });
  });
});
