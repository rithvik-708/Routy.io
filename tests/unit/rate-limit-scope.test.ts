import { describe, expect, it } from "vitest";
import { pino } from "pino";
import { loadEnv } from "../../src/config/env.js";
import type { ModelConfig } from "../../src/core/models/model.types.js";
import { NvidiaNimProvider } from "../../src/core/providers/nvidia-nim.provider.js";
import { OpenAICompatibleProvider } from "../../src/core/providers/openai-compatible.provider.js";
import { createProviderRegistryFromEnv } from "../../src/core/providers/provider-registry.js";
import { isFallbackEligible } from "../../src/core/routing/reliability/routing-fallback.js";
import { parseRoutingConfig } from "../../src/core/routing/routing.config.js";
import { buildSessionContext } from "../../src/core/routing/session/session-context.js";
import { SessionManager, type TurnRecord } from "../../src/core/sessions/session-manager.js";
import { InMemorySessionStore } from "../../src/core/sessions/session-store.js";
import { ProviderError } from "../../src/utils/errors.js";

const req = { providerModelId: "m", messages: [{ role: "user" as const, content: "hi" }], params: {} };
const opts = () => ({ signal: new AbortController().signal, requestId: "r1" });
const rateLimited: typeof fetch = async () => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "retry-after": "30" } });
const ok: typeof fetch = async () =>
  new Response(JSON.stringify({ id: "x", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }), { status: 200 });
const limits = { maxConcurrent: 4, requestsPerMinute: 0, queueTimeoutMs: 50 };

async function rejection(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ProviderError) return err;
    throw err;
  }
  throw new Error("expected a ProviderError");
}

/** Whether the provider admits a new call right away (its limiter is not pausing it). */
async function admitsNow(p: OpenAICompatibleProvider): Promise<boolean> {
  const started = p.limiter!.acquire().then((release) => (release(), true));
  const waited = new Promise<false>((r) => setTimeout(() => r(false), 20));
  return Promise.race([started, waited]);
}

describe("429 scope on ProviderError (R-43)", () => {
  it("is 'key' unless stated, and null for other kinds", () => {
    expect(new ProviderError({ kind: "rate_limit", providerId: "p" }).rateLimitScope).toBe("key");
    expect(new ProviderError({ kind: "rate_limit", providerId: "p", rateLimitScope: "model" }).rateLimitScope).toBe("model");
    expect(new ProviderError({ kind: "unavailable", providerId: "p", rateLimitScope: "model" }).rateLimitScope).toBeNull();
  });

  it("decides same-provider fallback; another provider is always eligible", () => {
    const m = (id: string, providerId = "p1") => ({ id, providerId }) as ModelConfig;
    const key = new ProviderError({ kind: "rate_limit", providerId: "p1", rateLimitScope: "key" });
    const model = new ProviderError({ kind: "rate_limit", providerId: "p1", rateLimitScope: "model" });
    expect(isFallbackEligible(key, m("a"), m("b"))).toBe(false);
    expect(isFallbackEligible(model, m("a"), m("b"))).toBe(true);
    expect(isFallbackEligible(key, m("a"), m("b", "p2"))).toBe(true);
    // Rejected credentials stay per key whatever the 429 scope.
    expect(isFallbackEligible(new ProviderError({ kind: "auth", providerId: "p1" }), m("a"), m("b"))).toBe(false);
  });
});

describe("provider adapters (R-43)", () => {
  it("NIM: an upstream 429 is per model and does not pause the provider's other models", async () => {
    const nim = new NvidiaNimProvider({ apiKey: "k", baseUrl: "http://nim.test/v1", timeoutMs: 1_000, fetchImpl: rateLimited, limits });
    const err = await rejection(nim.generate(req, opts()));
    expect(err).toMatchObject({ kind: "rate_limit", rateLimitScope: "model", retryAfterSeconds: 30 });
    expect(await admitsNow(nim)).toBe(true);
  });

  it("NIM: a per-model 429 holds that model alone for its Retry-After, without calling the upstream again", async () => {
    const calls: string[] = [];
    const byModel: typeof fetch = async (_url, init) => {
      const model = JSON.parse(String(init!.body)).model as string;
      calls.push(model);
      return model === "limited" ? rateLimited("" as never) : ok("" as never);
    };
    const nim = new NvidiaNimProvider({ apiKey: "k", baseUrl: "http://nim.test/v1", timeoutMs: 1_000, fetchImpl: byModel, limits });
    const limited = { ...req, providerModelId: "limited" };
    expect(await rejection(nim.generate(limited, opts()))).toMatchObject({ upstreamStatus: 429, rateLimitScope: "model" });
    // Held: refused at once with the remaining Retry-After, no second upstream call.
    const held = await rejection(nim.generate(limited, opts()));
    expect(held).toMatchObject({ kind: "rate_limit", rateLimitScope: "model", upstreamStatus: null });
    expect(held.retryAfterSeconds).toBeGreaterThanOrEqual(29);
    expect(held.retryAfterSeconds).toBeLessThanOrEqual(30);
    // Streams are held the same way.
    expect(await rejection((async () => { for await (const _ of nim.stream(limited, opts())) void _; })())).toMatchObject({ rateLimitScope: "model", upstreamStatus: null });
    // A sibling model of the same key is not held.
    await expect(nim.generate({ ...req, providerModelId: "other" }, opts())).resolves.toMatchObject({ upstreamStatus: 200 });
    expect(calls).toEqual(["limited", "other"]);
  });

  it("NIM: a call queued behind the limiter is refused if its model answered 429 meanwhile", async () => {
    let releaseFirst!: () => void;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const model = JSON.parse(String(init!.body)).model as string;
      if (model === "first") return new Promise<Response>((resolve) => (releaseFirst = () => resolve(rateLimited("" as never) as never)));
      return ok("" as never);
    };
    const nim = new NvidiaNimProvider({
      apiKey: "k",
      baseUrl: "http://nim.test/v1",
      timeoutMs: 5_000,
      fetchImpl,
      limits: { maxConcurrent: 1, requestsPerMinute: 0, queueTimeoutMs: 1_000 },
    });
    const first = rejection(nim.generate({ ...req, providerModelId: "first" }, opts()));
    await new Promise((r) => setTimeout(r, 5));
    // Waits for the only slot; by the time it gets it, "first" is held.
    const queued = rejection(nim.generate({ ...req, providerModelId: "first" }, opts()));
    releaseFirst();
    expect(await first).toMatchObject({ upstreamStatus: 429 });
    expect(await queued).toMatchObject({ kind: "rate_limit", rateLimitScope: "model", upstreamStatus: null });
    // The slot went back: another model still runs.
    await expect(nim.generate({ ...req, providerModelId: "second" }, opts())).resolves.toMatchObject({ upstreamStatus: 200 });
  });

  it("NIM can be configured per key", async () => {
    const nim = new NvidiaNimProvider({ apiKey: "k", baseUrl: "http://nim.test/v1", timeoutMs: 1_000, fetchImpl: rateLimited, limits, rateLimitScope: "key" });
    expect((await rejection(nim.generate(req, opts()))).rateLimitScope).toBe("key");
    expect(await admitsNow(nim)).toBe(false);
  });

  it("OpenAI-compatible default: an upstream 429 is per key and pauses the provider for Retry-After", async () => {
    const p = new OpenAICompatibleProvider({ id: "oai", apiKey: "k", baseUrl: "http://oai.test/v1", timeoutMs: 1_000, fetchImpl: rateLimited, limits });
    expect((await rejection(p.generate(req, opts()))).rateLimitScope).toBe("key");
    expect(await admitsNow(p)).toBe(false);
  });

  it("Routy's own queue refusal is per key even on a per-model provider", async () => {
    let releaseFirst!: () => void;
    const slow: typeof fetch = () => new Promise((resolve) => (releaseFirst = () => resolve(ok("" as never))));
    const nim = new NvidiaNimProvider({
      apiKey: "k",
      baseUrl: "http://nim.test/v1",
      timeoutMs: 5_000,
      fetchImpl: slow,
      limits: { maxConcurrent: 1, requestsPerMinute: 0, queueTimeoutMs: 10, maxQueued: 0 },
    });
    const first = nim.generate(req, opts());
    await new Promise((r) => setTimeout(r, 5));
    const err = await rejection(nim.generate(req, opts()));
    expect(err).toMatchObject({ kind: "rate_limit", rateLimitScope: "key" });
    releaseFirst();
    await first;
  });

  it("environment: NIM defaults to per model, OpenAI to per key, both configurable", async () => {
    const base = { ROUTY_API_KEY: "routy-test-key-0123456789", TELEMETRY_SINK: "log", NVIDIA_NIM_API_KEY: "nvapi-x", OPENAI_API_KEY: "sk-x" };
    expect(loadEnv(base)).toMatchObject({ NVIDIA_NIM_RATE_LIMIT_SCOPE: "model", OPENAI_RATE_LIMIT_SCOPE: "key" });
    const env = loadEnv({ ...base, NVIDIA_NIM_RATE_LIMIT_SCOPE: "key", OPENAI_RATE_LIMIT_SCOPE: "model" });
    const reg = createProviderRegistryFromEnv(env);
    expect((reg.get("nvidia-nim") as unknown as { cfg: { rateLimitScope: string } }).cfg.rateLimitScope).toBe("key");
    expect((reg.get("openai") as unknown as { cfg: { rateLimitScope: string } }).cfg.rateLimitScope).toBe("model");
    expect(() => loadEnv({ ...base, NVIDIA_NIM_RATE_LIMIT_SCOPE: "provider" })).toThrow();
  });
});

describe("session consecutive-failure count (R-43)", () => {
  const turn = (over: Partial<TurnRecord> = {}): TurnRecord => ({
    mode: "intelligent",
    model: "m-a",
    provider: "p",
    ok: true,
    errorCode: null,
    disconnected: false,
    latencyMs: 100,
    inputTokens: 10,
    outputTokens: 10,
    reasoningTokens: null,
    toolCalls: 1,
    fallbacks: 0,
    phase: null,
    action: "retain",
    ...over,
  });
  const keyLimited = turn({ ok: false, errorCode: "provider_rate_limited", keyRateLimited: true });
  const modelLimited = turn({ ok: false, errorCode: "provider_rate_limited" });

  async function contextAfter(turns: TurnRecord[]) {
    const cfg = parseRoutingConfig({ session: { sweepIntervalMs: 0 } }).session;
    const store = new InMemorySessionStore();
    const mgr = new SessionManager({ store, config: cfg, logger: pino({ level: "silent" }) });
    const ref = { id: "s-429", source: "routy_header" as const };
    const begin = { strategy: "balanced", affinity: "adaptive" as const, constraintNames: [] };
    for (const t of turns) {
      const l = await mgr.begin(ref, begin);
      if (!l.ok) throw new Error("expected ok");
      mgr.commit(l.lease, { action: l.lease.requestNumber === 1 ? "initial" : "retain", model: "m-a", provider: "p", complexity: "high" });
      mgr.recordTurn(l.lease, t);
    }
    await mgr.flush();
    const next = await mgr.begin(ref, begin);
    if (!next.ok) throw new Error("expected ok");
    return { ctx: buildSessionContext(next.lease, "adaptive"), store };
  }

  it("does not count key-wide 429s (two SDK retries of one step no longer switch the session)", async () => {
    const { ctx, store } = await contextAfter([turn(), keyLimited, keyLimited]);
    expect(ctx.consecutiveFailuresCurrent).toBe(0);
    expect(store.rows.get("s-429")!.recent.map((t) => t.keyRateLimited)).toEqual([undefined, true, true]);
  });

  it("a key-wide 429 neither counts nor breaks a run of real failures", async () => {
    const failed = turn({ ok: false, errorCode: "provider_unavailable" });
    expect((await contextAfter([turn(), failed, keyLimited, failed])).ctx.consecutiveFailuresCurrent).toBe(2);
  });

  it("counts per-model 429s as failures of that model", async () => {
    expect((await contextAfter([turn(), modelLimited, modelLimited])).ctx.consecutiveFailuresCurrent).toBe(2);
  });
});
