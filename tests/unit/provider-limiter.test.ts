import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LimiterRejected, ProviderLimiter } from "../../src/core/providers/provider-limiter.js";
import { OpenAICompatibleProvider } from "../../src/core/providers/openai-compatible.provider.js";
import { createProviderRegistryFromEnv } from "../../src/core/providers/provider-registry.js";
import { loadEnv } from "../../src/config/env.js";
import { ProviderError } from "../../src/utils/errors.js";

describe("ProviderLimiter (R-15)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("queues a burst above the concurrency cap instead of refusing it, and starts it in order", async () => {
    const lim = new ProviderLimiter({ maxConcurrent: 2, requestsPerMinute: 0, queueTimeoutMs: 10_000 });
    const r1 = await lim.acquire();
    const r2 = await lim.acquire();
    const order: number[] = [];
    const p3 = lim.acquire().then((r) => (order.push(3), r));
    const p4 = lim.acquire().then((r) => (order.push(4), r));
    expect(lim.stats()).toEqual({ inFlight: 2, queued: 2 });
    r1();
    const r3 = await p3;
    expect(order).toEqual([3]);
    r2();
    await p4;
    expect(order).toEqual([3, 4]);
    expect(lim.stats()).toEqual({ inFlight: 2, queued: 0 });
    r3();
    r3(); // releasing twice is harmless
    expect(lim.stats().inFlight).toBe(1);
  });

  it("holds only the named model after a per-model 429, until its Retry-After passes (R-43)", async () => {
    const lim = new ProviderLimiter({ maxConcurrent: 1, requestsPerMinute: 0, queueTimeoutMs: 10_000 });
    lim.noteRateLimited(2, "m1");
    expect(lim.modelHoldSeconds("m1")).toBe(2);
    expect(lim.modelHoldSeconds("m2")).toBe(0);
    // The provider itself is not paused.
    (await lim.acquire())();
    // A shorter later Retry-After does not cut the hold short; the cap is 60 s.
    lim.noteRateLimited(1, "m1");
    vi.advanceTimersByTime(1_500);
    expect(lim.modelHoldSeconds("m1")).toBe(1);
    vi.advanceTimersByTime(500);
    expect(lim.modelHoldSeconds("m1")).toBe(0);
    lim.noteRateLimited(3_600, "m1");
    expect(lim.modelHoldSeconds("m1")).toBe(60);
    lim.noteRateLimited(null, "m2");
    expect(lim.modelHoldSeconds("m2")).toBe(0);
  });

  it("paces starts to the configured rate", async () => {
    // 4 rpm: a burst of 1, then one token every 15 s.
    const lim = new ProviderLimiter({ maxConcurrent: 0, requestsPerMinute: 4, queueTimeoutMs: 60_000 });
    (await lim.acquire())();
    let started = false;
    const p = lim.acquire().then((r) => {
      started = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(started).toBe(true);
    (await p)();
  });

  it("refuses with a Retry-After hint once the queue wait is exceeded", async () => {
    const lim = new ProviderLimiter({ maxConcurrent: 1, requestsPerMinute: 0, queueTimeoutMs: 500 });
    const hold = await lim.acquire();
    const waiting = lim.acquire();
    const caught = waiting.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(501);
    const err = await caught;
    expect(err).toBeInstanceOf(LimiterRejected);
    expect((err as LimiterRejected).reason).toBe("queue_timeout");
    expect((err as LimiterRejected).retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(lim.stats().queued).toBe(0);
    hold();
  });

  it("refuses immediately when the queue is full, and drops a waiter whose client left", async () => {
    const lim = new ProviderLimiter({ maxConcurrent: 1, requestsPerMinute: 0, queueTimeoutMs: 10_000, maxQueued: 1 });
    const hold = await lim.acquire();
    const ac = new AbortController();
    const queued = lim.acquire(ac.signal).catch((e: unknown) => e);
    await expect(lim.acquire()).rejects.toMatchObject({ reason: "queue_full" });
    ac.abort(new Error("client left"));
    expect(await queued).toMatchObject({ message: "client left" });
    expect(lim.stats()).toEqual({ inFlight: 1, queued: 0 });
    hold();
  });

  it("holds new calls for an upstream 429's Retry-After", async () => {
    const lim = new ProviderLimiter({ maxConcurrent: 4, requestsPerMinute: 0, queueTimeoutMs: 10_000 });
    lim.noteRateLimited(2);
    let started = false;
    const p = lim.acquire().then((r) => ((started = true), r));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(started).toBe(true);
    (await p)();
  });
});

describe("provider adapter with limits (R-15)", () => {
  const req = { providerModelId: "m", messages: [{ role: "user" as const, content: "hi" }], params: {} };

  it("does not forward a burst above the cap: excess calls wait, then a queue timeout is a 429 with Retry-After", async () => {
    let inFlight = 0;
    let maxSeen = 0;
    const releases: Array<() => void> = [];
    const fetchImpl = (async () => {
      inFlight++;
      maxSeen = Math.max(maxSeen, inFlight);
      await new Promise<void>((r) => releases.push(r));
      inFlight--;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), { status: 200 });
    }) as typeof fetch;
    const p = new OpenAICompatibleProvider({
      id: "p",
      baseUrl: "http://x/v1",
      apiKey: "k",
      timeoutMs: 5_000,
      fetchImpl,
      limits: { maxConcurrent: 2, requestsPerMinute: 0, queueTimeoutMs: 100 },
    });
    const signal = new AbortController().signal;
    const calls = [0, 1, 2].map(() => p.generate(req, { signal, requestId: "r" }));
    const third = calls[2]!.catch((e: unknown) => e);
    const err = await third;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: "rate_limit", status: 429 });
    expect((err as ProviderError).retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(maxSeen).toBe(2);
    for (const r of releases) r();
    await Promise.all(calls.slice(0, 2));
  });
});

describe("limits from the environment (R-15)", () => {
  const base = { ROUTY_API_KEY: "routy-test-key-0123456789", TELEMETRY_SINK: "log", NVIDIA_NIM_API_KEY: "nvapi-x", OPENAI_API_KEY: "sk-x" };

  it("defaults NIM to the free-tier limits and leaves OpenAI unlimited", () => {
    const env = loadEnv(base);
    expect(env).toMatchObject({ NVIDIA_NIM_MAX_RPM: 40, NVIDIA_NIM_MAX_CONCURRENT: 8, OPENAI_MAX_RPM: 0, OPENAI_MAX_CONCURRENT: 0, PROVIDER_QUEUE_TIMEOUT_MS: 20_000 });
    const reg = createProviderRegistryFromEnv(env);
    expect((reg.get("nvidia-nim") as OpenAICompatibleProvider).limiter).not.toBeNull();
    expect((reg.get("openai") as OpenAICompatibleProvider).limiter).toBeNull();
  });

  it("0 disables the NIM limits", () => {
    const reg = createProviderRegistryFromEnv(loadEnv({ ...base, NVIDIA_NIM_MAX_RPM: "0", NVIDIA_NIM_MAX_CONCURRENT: "0" }));
    expect((reg.get("nvidia-nim") as OpenAICompatibleProvider).limiter).toBeNull();
  });
});
