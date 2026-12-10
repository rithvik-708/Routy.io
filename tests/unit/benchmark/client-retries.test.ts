import { describe, expect, it } from "vitest";
import { isPreContentInfraFailure, RoutyClient } from "../../../benchmarks/lib/client.js";

const sse = (events: Array<object | string>) =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const json = (status: number, code: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { code, message: "x" } }), { status, headers: { "content-type": "application/json", ...headers } });
const ok = () => sse([{ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }, "[DONE]"]);

function client(responses: Array<() => Response>, opts: { maxInfraRetries?: number } = {}) {
  const waits: number[] = [];
  let calls = 0;
  const c = new RoutyClient({
    baseUrl: "http://x",
    apiKey: "k",
    timeoutMs: 5_000,
    maxRetries: 4,
    ...opts,
    sleep: async (ms) => void waits.push(ms),
    fetchImpl: (async () => responses[Math.min(calls++, responses.length - 1)]!()) as typeof fetch,
  });
  return { c, waits, calls: () => calls };
}

describe("benchmark client: same-turn retry of pre-content infra failures (H-21)", () => {
  it.each([
    ["HTTP 504", () => json(504, "provider_timeout")],
    ["HTTP 503", () => json(503, "provider_unavailable")],
    ["in-band provider_timeout before any content", () => sse([{ error: { code: "provider_timeout", message: "x" } }])],
  ])("retries the same turn after %s, with back-off, and counts it", async (_name, fail) => {
    const { c, waits, calls } = client([fail, ok]);
    const r = await c.chat({ model: "m", messages: [] });
    expect(r).toMatchObject({ ok: true, content: "hi", retries: 1, infraRetries: 1 });
    expect(calls()).toBe(2);
    expect(waits).toEqual([10_000]);
  });

  it("gives up after maxInfraRetries, doubling the back-off", async () => {
    const { c, waits } = client([() => json(504, "provider_timeout")], { maxInfraRetries: 2 });
    const r = await c.chat({ model: "m", messages: [] });
    expect(r).toMatchObject({ ok: false, httpStatus: 504, retries: 2, infraRetries: 2 });
    expect(waits).toEqual([10_000, 20_000]);
  });

  it("does not retry once content reached the client, nor client timeouts or other errors", async () => {
    const midStream = () => sse([{ choices: [{ index: 0, delta: { content: "part" } }] }, { error: { code: "provider_timeout", message: "x" } }]);
    for (const fail of [midStream, () => json(400, "invalid_request"), () => json(502, "provider_bad_response")]) {
      const { c, calls } = client([fail, ok]);
      const r = await c.chat({ model: "m", messages: [] });
      expect(r.ok).toBe(false);
      expect(r.retries).toBe(0);
      expect(calls()).toBe(1);
    }
    expect(isPreContentInfraFailure({ ok: false, httpStatus: 0, errorCode: "client_timeout", ttftMs: null, content: "", reasoning: "", toolCalls: [] })).toBe(false);
  });

  it("keeps 429 retries separate and honours Retry-After", async () => {
    const { c, waits } = client([() => json(429, "provider_rate_limited", { "retry-after": "3" }), () => json(504, "provider_timeout"), ok]);
    const r = await c.chat({ model: "m", messages: [] });
    expect(r).toMatchObject({ ok: true, retries: 2, infraRetries: 1 });
    expect(waits).toEqual([3_000, 10_000]);
  });

  it("does not retry a 503 that is a routing refusal or policy rejection", async () => {
    const { c, calls } = client([() => json(503, "no_eligible_provider"), ok]);
    const r = await c.chat({ model: "m", messages: [] });
    expect(r).toMatchObject({ ok: false, httpStatus: 503, retries: 0 });
    expect(calls()).toBe(1);
  });

  it("makes no retry whose back-off would end past the deadline", async () => {
    const { c, calls, waits } = client([() => json(504, "provider_timeout"), ok]);
    const r = await c.chat({ model: "m", messages: [] }, {}, { deadline: performance.now() + 5_000 });
    expect(r).toMatchObject({ ok: false, httpStatus: 504, retries: 0 });
    expect(calls()).toBe(1);
    expect(waits).toEqual([]);
  });

  it("counts the failed attempts and back-off in a retried turn's latency", async () => {
    const c = new RoutyClient({
      baseUrl: "http://x",
      apiKey: "k",
      timeoutMs: 5_000,
      maxRetries: 4,
      infraRetryBaseMs: 30,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      fetchImpl: ((() => {
        let n = 0;
        return async () => (n++ === 0 ? json(504, "provider_timeout") : ok());
      })()) as typeof fetch,
    });
    const r = await c.chat({ model: "m", messages: [] });
    expect(r.ok).toBe(true);
    expect(r.infraRetryMs).toBeGreaterThanOrEqual(25);
    expect(r.latencyMs).toBeGreaterThanOrEqual(r.infraRetryMs!);
  });
});

