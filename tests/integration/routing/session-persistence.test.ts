import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionAnalyticsService } from "../../../src/analytics/session-analytics.service.js";
import { PostgresSessionStore } from "../../../src/core/sessions/session-store.postgres.js";
import { createDatabase, type DatabaseHandle } from "../../../src/database/client.js";
import { PostgresRoutingTelemetrySink } from "../../../src/observability/routing-telemetry.service.js";
import { PostgresTelemetrySink } from "../../../src/observability/telemetry.service.js";
import { completion, sendJson, sleep, startMockUpstream, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

const url = process.env["TEST_DATABASE_URL"];
const ADMIN = "routy-session-admin-key-0001";
const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const turn = (content = "Fix the failing test in src/a.mjs") => ({ model: "auto", messages: [{ role: "user", content }], tools: TOOLS });
const sess = (id: string) => ({ "x-routy-session-id": id });

describe.skipIf(!url)("session persistence and analytics (PostgreSQL)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  let db: DatabaseHandle;
  const admin = { authorization: `Bearer ${ADMIN}` };
  const get = (path: string, headers: Record<string, string> = admin) => fetch(`${app.baseUrl}${path}`, { headers });

  beforeAll(async () => {
    db = createDatabase(url!);
    await db.sql`truncate table inference_requests, routing_decisions, routing_sessions`;
    upstream = await startMockUpstream();
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ usage: { prompt_tokens: 100, completion_tokens: 20 } })));
    app = await startTestApp({
      upstreamUrl: upstream.url,
      routing: ROUTING,
      sink: new PostgresTelemetrySink(db),
      routingSink: new PostgresRoutingTelemetrySink(db),
      sessionStore: new PostgresSessionStore(db),
      sessionAnalytics: new SessionAnalyticsService(db),
      adminApiKey: ADMIN,
    });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
    await db?.close();
  });

  const flush = async () => {
    await routingSettled(app, 0);
    await app.telemetry.flush();
  };

  it("migration 0003 adds the session table and nullable columns", async () => {
    const cols = await db.sql`
      select table_name, column_name, is_nullable from information_schema.columns
      where column_name = 'session_id' and table_name in ('inference_requests', 'routing_decisions', 'routing_sessions')
      order by table_name`;
    expect(cols.map((c) => `${c["table_name"]}:${c["is_nullable"]}`)).toEqual(["inference_requests:YES", "routing_decisions:YES", "routing_sessions:NO"]);
  });

  it("persists sessions, per-request session ids and session decision fields", async () => {
    for (let i = 0; i < 3; i++) expect((await post(app, turn(), TEST_KEY, undefined, sess("pg-a"))).status).toBe(200);
    expect((await post(app, { model: "oai-test", messages: [{ role: "user", content: "hi" }] }, TEST_KEY, undefined, sess("pg-b"))).status).toBe(200);
    expect((await post(app, turn())).status).toBe(200); // no session
    await flush();

    const [a] = await db.sql`select * from routing_sessions where session_id = 'pg-a'`;
    expect(a).toMatchObject({ status: "active", request_count: 3, completed_count: 3, auto_request_count: 3, model_switches: 0, affinity_mode: "adaptive" });
    expect(Number(a!["total_input_tokens"])).toBe(300);
    expect((a!["model_history"] as any[])[0]).toMatchObject({ requests: 3, fromRequest: 1, toRequest: 3 });

    const reqs = await db.sql`select session_id, count(*)::int as n from inference_requests group by 1 order by 1 nulls last`;
    expect(reqs.map((r) => [r["session_id"], r["n"]])).toEqual([["pg-a", 3], ["pg-b", 1], [null, 1]]);

    // Decisions are inserted asynchronously, so insertion (id) order is not request order: order by request number.
    const rds = await db.sql`select session_id, session_action, task_phase, session_context, session_request_number from routing_decisions where session_id = 'pg-a' order by session_request_number, id`;
    expect(rds.map((r) => r["session_request_number"])).toEqual([1, 2, 3]);
    expect(rds.map((r) => r["session_action"])).toEqual(["initial", "retain", "retain"]);
    expect(rds[2]!["session_context"]).toMatchObject({ requestNumber: 3 });
    expect(rds[0]!["task_phase"]).toBe("debugging");
  });

  it("keeps aggregates consistent under concurrent requests of one session", async () => {
    upstream.setHandlers(async (_r, res) => {
      await sleep(15);
      sendJson(res, 200, completion({ usage: { prompt_tokens: 10, completion_tokens: 1 } }));
    });
    const results = await Promise.all(Array.from({ length: 15 }, () => post(app, turn(), TEST_KEY, undefined, sess("pg-concurrent"))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    await flush();
    const rows = await db.sql`select * from routing_sessions where session_id = 'pg-concurrent'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ request_count: 15, completed_count: 15 });
    expect(Number(rows[0]!["total_input_tokens"])).toBe(150);
    const actions = await db.sql`select session_action, count(*)::int as n from routing_decisions where session_id = 'pg-concurrent' group by 1 order by 1`;
    expect(Object.fromEntries(actions.map((r) => [r["session_action"], r["n"]]))).toEqual({ initial: 1, retain: 14 });
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ usage: { prompt_tokens: 100, completion_tokens: 20 } })));

    // The decisions endpoint lists them in request order, not insertion order (R-28).
    const all: any[] = [];
    let cursor: string | null = null;
    do {
      const page = (await (await get(`/v1/analytics/sessions/pg-concurrent/decisions?limit=4${cursor ? `&cursor=${cursor}` : ""}`)).json()) as any;
      all.push(...page.data);
      cursor = page.next_cursor;
    } while (cursor);
    expect(all.map((d) => d.session_request_number)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(new Set(all.map((d) => d.session_started_at)).size).toBe(1);
    expect(all[0].session_started_at).not.toBeNull();
  });

  const insertDecision = (id: string, sessionId: string, n: number | null, startedAt: string | null) => db.sql`
      insert into routing_decisions (decision_id, request_id, mode, strategy, inference_status, session_id, session_request_number, session_started_at)
      values (${id}, ${"r-" + id}, 'intelligent', 'balanced', 'success', ${sessionId}, ${n}, ${startedAt}::timestamptz)`;
  const listAll = async (sessionId: string, limit: number) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = (await (await get(`/v1/analytics/sessions/${sessionId}/decisions?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`)).json()) as any;
      ids.push(...page.data.map((d: any) => d.decision_id));
      cursor = page.next_cursor;
    } while (cursor);
    return ids;
  };

  it("lists an id reused after its session row was deleted after the earlier incarnation", async () => {
    // Legacy rows (no session_started_at), then two incarnations that each number from 1.
    await insertDecision("re-legacy", "pg-reused", 1, null);
    await insertDecision("re-b2", "pg-reused", 2, "2026-12-02T00:00:00Z");
    await insertDecision("re-a1", "pg-reused", 1, "2026-11-01T00:00:00Z");
    await insertDecision("re-b1", "pg-reused", 1, "2026-12-02T00:00:00Z");
    await insertDecision("re-a2", "pg-reused", 2, "2026-11-01T00:00:00Z");
    await insertDecision("re-anone", "pg-reused", null, "2026-11-01T00:00:00Z");
    const expected = ["re-legacy", "re-a1", "re-a2", "re-anone", "re-b1", "re-b2"];
    for (const limit of [1, 2, 4, 10]) expect(await listAll("pg-reused", limit)).toEqual(expected);
  });

  it("keeps paging after the cursor's row was deleted (retention)", async () => {
    for (const n of [1, 2, 3, 4]) await insertDecision(`del-${n}`, "pg-deleted", n, "2026-12-01T00:00:00Z");
    const first = (await (await get("/v1/analytics/sessions/pg-deleted/decisions?limit=2")).json()) as any;
    await db.sql`delete from routing_decisions where decision_id = 'del-2'`;
    const rest = (await (await get(`/v1/analytics/sessions/pg-deleted/decisions?limit=10&cursor=${first.next_cursor}`)).json()) as any;
    expect(rest.data.map((d: any) => d.decision_id)).toEqual(["del-3", "del-4"]);
    // A plain-id cursor (issued before cursors carried the sort key) still works, even for a deleted row.
    const [row] = await db.sql`select id from routing_decisions where decision_id = 'del-3'`;
    const legacy = (await (await get(`/v1/analytics/sessions/pg-deleted/decisions?limit=10&cursor=${row!["id"]}`)).json()) as any;
    expect(legacy.data.map((d: any) => d.decision_id)).toEqual(["del-4"]);
    await db.sql`delete from routing_decisions where decision_id = 'del-3'`;
    const gone = (await (await get(`/v1/analytics/sessions/pg-deleted/decisions?limit=10&cursor=${row!["id"]}`)).json()) as any;
    expect(gone.data.map((d: any) => d.decision_id)).toEqual(["del-4"]);
  });

  it("puts decisions without a request number last, by id", async () => {
    await db.sql`
      insert into routing_decisions (decision_id, request_id, mode, strategy, inference_status, session_id, session_request_number)
      values ('rd-nonum', 'r-nonum', 'intelligent', 'balanced', 'success', 'pg-mixed', null),
             ('rd-two', 'r-two', 'intelligent', 'balanced', 'success', 'pg-mixed', 2),
             ('rd-one', 'r-one', 'intelligent', 'balanced', 'success', 'pg-mixed', 1)`;
    const page = (await (await get("/v1/analytics/sessions/pg-mixed/decisions?limit=1")).json()) as any;
    const rest = (await (await get(`/v1/analytics/sessions/pg-mixed/decisions?limit=10&cursor=${page.next_cursor}`)).json()) as any;
    expect([...page.data, ...rest.data].map((d: any) => d.decision_id)).toEqual(["rd-one", "rd-two", "rd-nonum"]);
  });

  it("persists forced model switches with their explanation", async () => {
    const r1 = await post(app, turn(), TEST_KEY, undefined, sess("pg-switch"));
    const preferred = r1.headers.get("x-routy-model")!;
    for (let i = 0; i < 3; i++) app.modelHealth.recordFailure(preferred, "unavailable");
    const r2 = await post(app, turn(), TEST_KEY, undefined, sess("pg-switch"));
    expect(r2.headers.get("x-routy-session-action")).toBe("forced_switch");
    app.modelHealth.recordSuccess(preferred);
    await flush();
    const [s] = await db.sql`select model_switches, forced_switches, current_model, model_history from routing_sessions where session_id = 'pg-switch'`;
    expect(s).toMatchObject({ model_switches: 1, forced_switches: 1, current_model: r2.headers.get("x-routy-model") });
    expect((s!["model_history"] as any[]).map((m) => m.model)).toEqual([preferred, r2.headers.get("x-routy-model")]);
    const [d] = await db.sql`select session_reason from routing_decisions where session_id = 'pg-switch' and session_action = 'forced_switch'`;
    expect(d!["session_reason"]).toMatch(/^model_down/);
  });

  it("serves session analytics (admin only) with pagination", async () => {
    expect((await get("/v1/analytics/sessions/summary", { authorization: `Bearer ${TEST_KEY}` })).status).toBe(401);
    const summary = (await (await get("/v1/analytics/sessions/summary")).json()) as any;
    expect(summary.total_sessions).toBe(4);
    expect(summary.active_sessions).toBe(4);
    expect(summary.avg_requests_per_session).toBeGreaterThan(1);
    expect(summary.tokens.input).toBeGreaterThan(0);
    expect(summary.avg_model_switches).toBe(0.25);

    const p1 = (await (await get("/v1/analytics/sessions?limit=2")).json()) as any;
    expect(p1.data).toHaveLength(2);
    expect(p1.has_more).toBe(true);
    const p2 = (await (await get(`/v1/analytics/sessions?limit=2&cursor=${p1.next_cursor}`)).json()) as any;
    expect(p2.data).toHaveLength(2);
    expect(p2.has_more).toBe(false);
    expect(new Set([...p1.data, ...p2.data].map((s: any) => s.session_id)).size).toBe(4);
    expect(((await (await get("/v1/analytics/sessions?affinity=adaptive")).json()) as any).data.length).toBe(3);
    expect((await get("/v1/analytics/sessions?limit=500")).status).toBe(400);

    const one = (await (await get("/v1/analytics/sessions/pg-a")).json()) as any;
    expect(one).toMatchObject({ sessionId: "pg-a", requestCount: 3, provider_history: ["nvidia-nim"] });
    expect(one.recent_requests).toHaveLength(3);
    expect((await get("/v1/analytics/sessions/unknown-session")).status).toBe(404);

    const d1 = (await (await get("/v1/analytics/sessions/pg-a/decisions?limit=2")).json()) as any;
    expect(d1.data.map((d: any) => d.session_action)).toEqual(["initial", "retain"]);
    expect(d1.data.map((d: any) => d.session_request_number)).toEqual([1, 2]);
    const d2 = (await (await get(`/v1/analytics/sessions/pg-a/decisions?limit=2&cursor=${d1.next_cursor}`)).json()) as any;
    expect(d2.data.map((d: any) => d.session_action)).toEqual(["retain"]);
    expect(d2.has_more).toBe(false);
  });

  it("explains session-aware routing without changing the session", async () => {
    const before = await db.sql`select request_count, version from routing_sessions where session_id = 'pg-a'`;
    const res = await fetch(`${app.baseUrl}/v1/routing/session/explain`, {
      method: "POST",
      headers: { ...admin, "content-type": "application/json", ...sess("pg-a") },
      body: JSON.stringify(turn()),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.session).toMatchObject({ id: "pg-a", known: true, request_count: 3 });
    expect(body.affinity_outcome.action).toBe("retain");
    expect(typeof body.request_level_selected_model).toBe("string");
    await flush();
    const after = await db.sql`select request_count, version from routing_sessions where session_id = 'pg-a'`;
    expect(after).toEqual(before);

    const noSession = await fetch(`${app.baseUrl}/v1/routing/session/explain`, { method: "POST", headers: { ...admin, "content-type": "application/json" }, body: JSON.stringify(turn()) });
    expect(noSession.status).toBe(400);
    const unauth = await fetch(`${app.baseUrl}/v1/routing/session/explain`, { method: "POST", headers: { authorization: `Bearer ${TEST_KEY}`, "content-type": "application/json", ...sess("pg-a") }, body: JSON.stringify(turn()) });
    expect(unauth.status).toBe(401);
  });

  it("store: never lets an older snapshot overwrite a newer one; expires and cleans up", async () => {
    const store = new PostgresSessionStore(db);
    const s = (await store.load("pg-b"))!;
    const newer = { ...s, version: s.version + 5, requestCount: 99 };
    await store.save(newer);
    await store.save({ ...s, version: s.version + 1, requestCount: 1 });
    expect((await store.load("pg-b"))!.requestCount).toBe(99);

    const future = new Date(Date.now() + 3_600_000);
    expect(await store.expireIdle(future, future)).toBeGreaterThanOrEqual(1);
    const expired = (await store.load("pg-b"))!;
    expect(expired.status).toBe("expired");
    expect(await store.deleteEndedBefore(new Date(Date.now() + 7_200_000))).toBeGreaterThanOrEqual(1);
    expect(await store.load("pg-b")).toBeNull();
  });
});
