import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { resolveSessionRef } from "../../../src/core/sessions/session-id.js";
import { SessionManager, type TurnRecord } from "../../../src/core/sessions/session-manager.js";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import type { SessionState } from "../../../src/core/sessions/session.types.js";
import { buildSessionContext } from "../../../src/core/routing/session/session-context.js";

const logger = pino({ level: "silent" });
const ref = (id = "sess-1") => ({ id, source: "routy_header" as const });
const begin = { strategy: "balanced", affinity: "adaptive" as const, constraintNames: [] };

function manager(opts: { config?: Record<string, unknown>; store?: InMemorySessionStore; clock?: { t: number } } = {}) {
  const cfg = parseRoutingConfig({ session: { sweepIntervalMs: 0, ...(opts.config ?? {}) } }).session;
  const store = opts.store ?? new InMemorySessionStore();
  const clock = opts.clock ?? { t: 1_800_000_000_000 };
  return { mgr: new SessionManager({ store, config: cfg, logger, now: () => clock.t }), store, clock };
}

const turn = (over: Partial<TurnRecord> = {}): TurnRecord => ({
  mode: "intelligent",
  model: "m-a",
  provider: "p",
  ok: true,
  errorCode: null,
  disconnected: false,
  latencyMs: 100,
  inputTokens: 10,
  outputTokens: 5,
  reasoningTokens: 2,
  toolCalls: 1,
  fallbacks: 0,
  phase: "implementation",
  action: "retain",
  ...over,
});

class FailingStore extends InMemorySessionStore {
  override readonly name = "failing";
  failLoads = true;
  failSaves = false;
  loads = 0;
  delayMs = 0;
  override async load(id: string): Promise<SessionState | null> {
    this.loads++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failLoads) throw new Error("db down");
    return super.load(id);
  }
  override async save(s: SessionState): Promise<void> {
    if (this.failSaves) throw new Error("db down");
    return super.save(s);
  }
}

describe("session id resolution", () => {
  const clientHeaders = ["x-opencode-session-id"];
  it("prefers routing.session_id, then X-Routy-Session-ID, then allowlisted client headers", () => {
    const headers = { "x-routy-session-id": "hdr", "x-opencode-session-id": "ses_oc" };
    expect(resolveSessionRef({ bodySessionId: "body", headers, clientHeaders })).toEqual({ id: "body", source: "routy_body" });
    expect(resolveSessionRef({ bodySessionId: undefined, headers, clientHeaders })).toEqual({ id: "hdr", source: "routy_header" });
    expect(resolveSessionRef({ bodySessionId: undefined, headers: { "x-opencode-session-id": "ses_oc" }, clientHeaders })).toEqual({
      id: "ses_oc",
      source: "client_header:x-opencode-session-id",
    });
  });
  it("returns null without any session id (request-level routing)", () => {
    expect(resolveSessionRef({ bodySessionId: undefined, headers: { "x-session-id": "generic" }, clientHeaders })).toBeNull();
  });
  it("rejects malformed explicit ids with 400 but ignores malformed client headers", () => {
    expect(() => resolveSessionRef({ bodySessionId: "bad id!", headers: {}, clientHeaders })).toThrow(/session_id/);
    expect(() => resolveSessionRef({ bodySessionId: undefined, headers: { "x-routy-session-id": "x".repeat(129) }, clientHeaders })).toThrow(
      /X-Routy-Session-ID/,
    );
    const ignored: string[] = [];
    expect(resolveSessionRef({ bodySessionId: undefined, headers: { "x-opencode-session-id": "has space" }, clientHeaders, onIgnored: (h) => ignored.push(h) })).toBeNull();
    expect(ignored).toEqual(["x-opencode-session-id"]);
  });

  it("accepts OpenCode 1.x and 2.x session headers by default (R-38)", () => {
    const defaults = parseRoutingConfig({}).session.clientHeaders;
    expect(defaults).toEqual(["x-opencode-session-id", "x-session-affinity", "x-session-id"]);
    // Each header is picked up on its own.
    for (const name of defaults) {
      expect(resolveSessionRef({ bodySessionId: undefined, headers: { [name]: "ses_oc1" }, clientHeaders: defaults })).toEqual({
        id: "ses_oc1",
        source: `client_header:${name}`,
      });
    }
    // OpenCode 1.18 sends both 1.x headers: the first allowlisted one names the source.
    expect(
      resolveSessionRef({ bodySessionId: undefined, headers: { "x-session-id": "ses_1", "x-session-affinity": "ses_1" }, clientHeaders: defaults }),
    ).toEqual({ id: "ses_1", source: "client_header:x-session-affinity" });
    // A malformed first header does not hide a valid later one.
    const ignored: string[] = [];
    expect(
      resolveSessionRef({
        bodySessionId: undefined,
        headers: { "x-session-affinity": "bad value!", "x-session-id": "ses_2" },
        clientHeaders: defaults,
        onIgnored: (h) => ignored.push(h),
      }),
    ).toEqual({ id: "ses_2", source: "client_header:x-session-id" });
    expect(ignored).toEqual(["x-session-affinity"]);
    // The explicit Routy header still wins over client headers.
    expect(
      resolveSessionRef({ bodySessionId: undefined, headers: { "x-routy-session-id": "mine", "x-session-affinity": "theirs" }, clientHeaders: defaults }),
    ).toEqual({ id: "mine", source: "routy_header" });
  });
});

describe("SessionManager lifecycle", () => {
  it("creates a session on first use and reuses it", async () => {
    const { mgr, store } = manager();
    const a = await mgr.begin(ref(), begin);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.lease.requestNumber).toBe(1);
    expect(a.lease.state.initialRouting).toEqual({ strategy: "balanced", affinity: "adaptive", constraints: [] });
    mgr.recordTurn(a.lease, turn());
    const b = await mgr.begin(ref(), begin);
    if (!b.ok) throw new Error("expected ok");
    expect(b.lease.requestNumber).toBe(2);
    expect(b.lease.state).toBe(a.lease.state);
    mgr.recordTurn(b.lease, turn({ ok: false, errorCode: "upstream_error", toolCalls: 0 }));
    await mgr.flush();
    const row = store.rows.get("sess-1")!;
    expect(row.requestCount).toBe(2);
    expect(row.completedCount).toBe(2);
    expect(row.errorCount).toBe(1);
    expect(row.toolCallCount).toBe(1);
    expect(row.totalReasoningTokens).toBe(4);
    expect(row.modelHistory).toEqual([{ model: "m-a", provider: "p", fromRequest: 1, toRequest: 2, requests: 2, errors: 1 }]);
    expect(row.recent).toHaveLength(2);
  });

  it("loads a persisted session after a restart (cache miss)", async () => {
    const store = new InMemorySessionStore();
    const first = manager({ store });
    const a = await first.mgr.begin(ref(), begin);
    if (!a.ok) throw new Error("expected ok");
    first.mgr.commit(a.lease, { action: "initial", model: "m-a", provider: "p", complexity: "high" });
    first.mgr.recordTurn(a.lease, turn());
    await first.mgr.flush();
    const second = manager({ store });
    const b = await second.mgr.begin(ref(), begin);
    if (!b.ok) throw new Error("expected ok");
    expect(b.lease.requestNumber).toBe(2);
    expect(b.lease.state.currentModel).toBe("m-a");
  });

  it("revives an expired session: new generation, affinity reset, aggregates kept", async () => {
    const { mgr, clock } = manager({ config: { idleTimeoutMs: 1_000 } });
    const a = await mgr.begin(ref(), begin);
    if (!a.ok) throw new Error("expected ok");
    mgr.commit(a.lease, { action: "initial", model: "m-a", provider: "p", complexity: "low" });
    mgr.recordTurn(a.lease, turn());
    clock.t += 5_000;
    const b = await mgr.begin(ref(), begin);
    if (!b.ok) throw new Error("expected ok");
    expect(b.lease.revivedFrom).toBe("expired");
    expect(b.lease.state.generation).toBe(2);
    expect(b.lease.state.currentModel).toBeNull();
    expect(b.lease.state.completedCount).toBe(1);
  });

  it("terminates a session; reuse revives it as a new generation", async () => {
    const { mgr } = manager();
    const a = await mgr.begin(ref(), begin);
    if (!a.ok) throw new Error("expected ok");
    mgr.recordTurn(a.lease, turn());
    const t = await mgr.terminate("sess-1");
    expect(t?.status).toBe("terminated");
    expect(await mgr.terminate("unknown")).toBeNull();
    const b = await mgr.begin(ref(), begin);
    if (!b.ok) throw new Error("expected ok");
    expect(b.lease.revivedFrom).toBe("terminated");
    expect(b.lease.state.status).toBe("active");
  });

  it("sweeps idle sessions to expired", async () => {
    const { mgr, store, clock } = manager({ config: { idleTimeoutMs: 1_000 } });
    const a = await mgr.begin(ref(), begin);
    if (!a.ok) throw new Error("expected ok");
    mgr.recordTurn(a.lease, turn());
    clock.t += 2_000;
    const r = await mgr.sweep();
    expect(r.cached).toBe(1);
    await mgr.flush();
    expect(store.rows.get("sess-1")!.status).toBe("expired");
    expect(store.rows.get("sess-1")!.endReason).toBe("idle_timeout");
    clock.t += 40 * 86_400_000;
    expect(await mgr.cleanup(30)).toBe(1);
    expect(store.rows.size).toBe(0);
  });

  it("evicts idle sessions instead of refusing a new one at capacity (R-36)", async () => {
    const { mgr, store } = manager({ config: { maxActiveSessions: 3, cacheMaxEntries: 3 } });
    for (const id of ["s1", "s2", "s3"]) {
      const b = await mgr.begin(ref(id), begin);
      if (!b.ok) throw new Error("expected ok");
      mgr.recordTurn(b.lease, turn());
    }
    await mgr.flush();
    const r = await mgr.begin(ref("s4"), begin);
    expect(r.ok).toBe(true);
    expect(mgr.cachedSessions).toBe(3);
    // The evicted session (least recently used) was persisted and reloads on its next request.
    expect(store.rows.has("s1")).toBe(true);
    const again = await mgr.begin(ref("s1"), begin);
    if (!again.ok) throw new Error("expected ok");
    expect(again.lease.state.requestCount).toBe(2);
  });

  it("bounds the capacity eviction scan, refusing when the first entries are all busy (R-36)", async () => {
    const { mgr } = manager({ config: { maxActiveSessions: 300, cacheMaxEntries: 300 } });
    for (let i = 0; i < 299; i++) expect((await mgr.begin(ref(`busy${i}`), begin)).ok).toBe(true); // in flight
    const idle = await mgr.begin(ref("idle"), begin);
    if (!idle.ok) throw new Error("expected ok");
    mgr.recordTurn(idle.lease, turn());
    await mgr.flush();
    // The only idle session is entry 300, past the 256 visited: refused without a full scan.
    expect(await mgr.begin(ref("new"), begin)).toMatchObject({ ok: false, reason: "capacity" });
  });

  it("still refuses when every cached session is in use (R-36)", async () => {
    const { mgr } = manager({ config: { maxActiveSessions: 2, cacheMaxEntries: 2 } });
    for (const id of ["busy1", "busy2"]) expect((await mgr.begin(ref(id), begin)).ok).toBe(true); // requests in flight
    expect(await mgr.begin(ref("new"), begin)).toMatchObject({ ok: false, reason: "capacity" });
  });

  it("deletes ended sessions past retention from the sweeper, at most once per cleanup interval (D-18)", async () => {
    const endedSession = async (mgr: SessionManager, clock: { t: number }, id: string) => {
      const a = await mgr.begin(ref(id), begin);
      if (!a.ok) throw new Error("expected ok");
      mgr.recordTurn(a.lease, turn());
      clock.t += 2_000;
      await mgr.sweep(); // expires it (and runs the first cleanup, which finds nothing old enough)
      await mgr.flush();
    };

    const daily = manager({ config: { idleTimeoutMs: 1_000, retentionDays: 30, cleanupIntervalMs: 86_400_000 } });
    await endedSession(daily.mgr, daily.clock, "sess-1");
    expect(daily.store.rows.get("sess-1")!.status).toBe("expired");
    daily.clock.t += 31 * 86_400_000;
    await daily.mgr.sweep();
    expect(daily.store.rows.size).toBe(0);

    const rare = manager({ config: { idleTimeoutMs: 1_000, retentionDays: 30, cleanupIntervalMs: 365 * 86_400_000 } });
    await endedSession(rare.mgr, rare.clock, "sess-2");
    rare.clock.t += 31 * 86_400_000;
    await rare.mgr.sweep(); // past retention, but the last cleanup was less than an interval ago
    expect(rare.store.rows.has("sess-2")).toBe(true);
  });

  it("does not count client disconnects as errors", async () => {
    const { mgr } = manager();
    const a = await mgr.begin(ref(), begin);
    if (!a.ok) throw new Error("expected ok");
    mgr.recordTurn(a.lease, turn({ ok: false, disconnected: true, errorCode: "client_disconnected" }));
    expect(a.lease.state.errorCount).toBe(0);
  });

  it("caps session metadata at 8 keys", async () => {
    const { mgr } = manager();
    const metadata = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "v"]));
    const a = await mgr.begin(ref(), { ...begin, metadata });
    if (!a.ok) throw new Error("expected ok");
    expect(Object.keys(a.lease.state.taskMetadata!)).toHaveLength(8);
  });
});

describe("SessionManager failure policy and concurrency", () => {
  it("returns unavailable when the store fails, then opens the breaker", async () => {
    const store = new FailingStore();
    const { mgr } = manager({ store, config: { breakerFailures: 2, breakerCooldownMs: 60_000 } });
    expect(await mgr.begin(ref("a"), begin)).toEqual({ ok: false, reason: "store_error" });
    expect(await mgr.begin(ref("b"), begin)).toEqual({ ok: false, reason: "store_error" });
    expect(await mgr.begin(ref("c"), begin)).toEqual({ ok: false, reason: "breaker_open" });
    expect(store.loads).toBe(2);
  });

  it("times out slow lookups", async () => {
    const store = new FailingStore();
    store.failLoads = false;
    store.delayMs = 200;
    const { mgr } = manager({ store, config: { lookupTimeoutMs: 20 } });
    expect(await mgr.begin(ref(), begin)).toEqual({ ok: false, reason: "store_timeout" });
  });

  it("save failures never throw to the caller", async () => {
    const store = new FailingStore();
    store.failLoads = false;
    store.failSaves = true;
    const { mgr } = manager({ store });
    const a = await mgr.begin(ref(), begin);
    expect(a.ok).toBe(true);
    await mgr.flush();
  });

  it("shares one store lookup between concurrent cache misses", async () => {
    const store = new FailingStore();
    store.failLoads = false;
    store.delayMs = 10;
    const { mgr } = manager({ store });
    const results = await Promise.all(Array.from({ length: 10 }, () => mgr.begin(ref(), begin)));
    expect(store.loads).toBe(1);
    expect(results.every((r) => r.ok)).toBe(true);
    const numbers = results.map((r) => (r.ok ? r.lease.requestNumber : 0)).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const states = new Set(results.map((r) => (r.ok ? r.lease.state : null)));
    expect(states.size).toBe(1);
  });

  it("serializes work under the per-session lock", async () => {
    const { mgr } = manager();
    const order: string[] = [];
    await Promise.all(
      [30, 1, 10].map((ms, i) =>
        mgr.withLock("s", async () => {
          order.push(`start${i}`);
          await new Promise((r) => setTimeout(r, ms));
          order.push(`end${i}`);
        }),
      ),
    );
    expect(order).toEqual(["start0", "end0", "start1", "end1", "start2", "end2"]);
  });

  it("refuses new sessions beyond capacity", async () => {
    const { mgr } = manager({ config: { maxActiveSessions: 2 } });
    expect((await mgr.begin(ref("a"), begin)).ok).toBe(true);
    expect((await mgr.begin(ref("b"), begin)).ok).toBe(true);
    expect(await mgr.begin(ref("c"), begin)).toEqual({ ok: false, reason: "capacity" });
    expect((await mgr.begin(ref("a"), begin)).ok).toBe(true);
  });

  it("evicts idle sessions from the cache beyond cacheMaxEntries, keeping in-flight ones", async () => {
    const { mgr } = manager({ config: { cacheMaxEntries: 2 } });
    const a = await mgr.begin(ref("a"), begin);
    const b = await mgr.begin(ref("b"), begin);
    if (!a.ok || !b.ok) throw new Error("expected ok");
    mgr.recordTurn(b.lease, turn());
    await mgr.flush();
    await mgr.begin(ref("c"), begin);
    expect(mgr.cachedSessions).toBe(2); // "b" (idle) evicted, "a" (in flight) kept
  });

  it("counts switches on commit and fallback adoption", async () => {
    const { mgr } = manager();
    const a = await mgr.begin(ref(), begin);
    if (!a.ok) throw new Error("expected ok");
    mgr.commit(a.lease, { action: "initial", model: "m-a", provider: "p", complexity: "medium" });
    expect(a.lease.state.modelSwitches).toBe(0);
    mgr.commit(a.lease, { action: "switch", model: "m-b", provider: "p", complexity: "high" });
    expect(a.lease.state.modelSwitches).toBe(1);
    expect(a.lease.state.affinity.lastSwitchAt).toBe(1);
    mgr.adoptExecutedModel(a.lease, "m-c", "p2");
    expect(a.lease.state.currentModel).toBe("m-c");
    expect(a.lease.state.forcedSwitches).toBe(1);
    expect(a.lease.state.modelSwitches).toBe(2);
  });
});

describe("cut-off turns in the session context", () => {
  async function session(turns: TurnRecord[], current = "m-a", store = new InMemorySessionStore()) {
    const { mgr } = manager({ store });
    for (const t of turns) {
      const l = await mgr.begin(ref(), begin);
      if (!l.ok) throw new Error("expected ok");
      mgr.commit(l.lease, { action: l.lease.requestNumber === 1 ? "initial" : "switch", model: current, provider: "p", complexity: "high" });
      mgr.recordTurn(l.lease, t);
    }
    await mgr.flush();
    const next = await mgr.begin(ref(), begin);
    if (!next.ok) throw new Error("expected ok");
    return { mgr, lease: next.lease, store };
  }

  it("records truncated only when set, and the context flags the last turn", async () => {
    const { lease, store } = await session([turn(), turn({ truncated: true, toolCalls: 0 })]);
    expect(store.rows.get("sess-1")!.recent.map((t) => t.truncated)).toEqual([undefined, true]);
    expect(buildSessionContext(lease, "adaptive")).toMatchObject({ lastTurnTruncated: true, truncatedModels: ["m-a"] });
  });

  it("a later normal turn clears lastTurnTruncated but keeps the model in truncatedModels", async () => {
    const { lease } = await session([turn({ truncated: true, toolCalls: 0 }), turn()]);
    expect(buildSessionContext(lease, "adaptive")).toMatchObject({ lastTurnTruncated: false, truncatedModels: ["m-a"] });
  });

  it("a trailing client disconnect does not hide the cut-off", async () => {
    const { lease } = await session([turn({ truncated: true, toolCalls: 0 }), turn({ ok: false, disconnected: true, errorCode: "client_disconnected" })]);
    expect(buildSessionContext(lease, "adaptive").lastTurnTruncated).toBe(true);
  });

  it("averages output over the current model's own completed agent turns only", async () => {
    const { lease } = await session([
      turn({ outputTokens: 2_000 }),
      turn({ outputTokens: 20, mode: "fixed", model: "m-small" }), // side request
      turn({ outputTokens: 1_024, truncated: true, toolCalls: 0 }), // the client's cap, not the model's length
      turn({ outputTokens: 300, model: "m-b" }), // another model
      turn({ outputTokens: 4_000, ok: false, errorCode: "provider_timeout" }),
      turn({ outputTokens: 3_000 }),
    ]);
    expect(buildSessionContext(lease, "adaptive")).toMatchObject({ avgOutputTokens: 2_500, outputSamples: 2 });
  });

  it("judges latency on the current model's successful turns only", async () => {
    const { lease } = await session([turn({ latencyMs: 1_000 }), turn({ latencyMs: 60_000, ok: false, errorCode: "provider_timeout" }), turn({ latencyMs: 2_000 })]);
    expect(buildSessionContext(lease, "adaptive").recentLatenciesCurrentMs).toEqual([1_000, 2_000]);
  });

  it("a cut-off on another model is not the current model's cut-off", async () => {
    const { lease } = await session([turn({ model: "m-b", truncated: true, toolCalls: 0 })]);
    expect(buildSessionContext(lease, "adaptive")).toMatchObject({ lastTurnTruncated: false, truncatedModels: ["m-b"] });
  });

  it("a side request on another model does not hide the current model's mid-stream failure", async () => {
    const { lease } = await session([turn({ ok: false, midStreamFailure: true, errorCode: "provider_timeout" }), turn({ model: "m-small" })]);
    expect(buildSessionContext(lease, "adaptive")).toMatchObject({ currentModel: "m-a", lastTurnMidStreamFailure: true, midStreamFailedModels: ["m-a"] });
  });

  it("loads a legacy persisted row whose recent turns have no truncated field", async () => {
    const store = new InMemorySessionStore();
    await session([turn(), turn()], "m-a", store);
    const row = store.rows.get("sess-1")!;
    for (const t of row.recent) delete (t as { truncated?: boolean }).truncated;
    const fresh = manager({ store });
    const b = await fresh.mgr.begin(ref(), begin);
    if (!b.ok) throw new Error("expected ok");
    expect(buildSessionContext(b.lease, "adaptive")).toMatchObject({ currentModel: "m-a", lastTurnTruncated: false, truncatedModels: [] });
  });
});
