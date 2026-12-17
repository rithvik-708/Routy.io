import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UsageCounter } from "../../src/cloud/usage-counter.js";
import type { KeyRow } from "../../src/cloud/key-authenticator.js";
import { PostgresSessionStore } from "../../src/core/sessions/session-store.postgres.js";
import { PostgresRoutingTelemetrySink } from "../../src/observability/routing-telemetry.service.js";
import { PostgresTelemetrySink } from "../../src/observability/telemetry.service.js";
import { APP_URL, makeTenant, startCloudApp, type CloudTestApp, type TestTenant } from "../helpers/cloud-app.js";
import { createCloudDatabase, type CloudDatabase } from "../helpers/cloud-db.js";

// GW-5 (contract C10): the daily limit through the real app and Postgres, as routy_gateway.

const url = process.env["TEST_DATABASE_URL"];

describe.skipIf(!url)("daily limits (PostgreSQL)", () => {
  let cloudDb: CloudDatabase;
  beforeAll(async () => {
    cloudDb = await createCloudDatabase(url!, "routy_cloud_limits_test");
  }, 60_000);
  afterAll(async () => {
    await cloudDb?.close();
  });

  const start = (tenants: TestTenant[], usage?: UsageCounter): Promise<CloudTestApp> =>
    startCloudApp({
      tenants,
      ...(usage ? { usage } : { sql: cloudDb.gateway.sql }),
      telemetrySink: new PostgresTelemetrySink(cloudDb.gateway),
      routingSink: new PostgresRoutingTelemetrySink(cloudDb.gateway),
      app: { sessionStore: new PostgresSessionStore(cloudDb.gateway) },
    });
  const limited = (over: Partial<KeyRow> = {}, providers: Parameters<typeof makeTenant>[1] = ["openai"]) => makeTenant("limits", providers, { effective_plan: "free", daily_request_limit: 3, ...over });
  const usageRow = async (t: TestTenant) =>
    (
      await cloudDb.gateway.sql`
        select requests::int, analysed_requests::int as analysed, unanalysed_requests::int as unanalysed, blocked_requests::int as blocked,
               proxied_requests::int as proxied, input_tokens::int as input, cost_usd::float8 as cost
        from project_usage_daily where environment_id = ${t.row.environment_id}`
    )[0];
  const count = async (table: string, t: TestTenant) => {
    const sql = cloudDb.gateway.sql;
    return (await sql<{ n: number }[]>`select count(*)::int as n from ${sql(table)} where project_id = ${t.row.project_id}`)[0]!.n;
  };
  const limitHeaders = (h: Record<string, unknown>) => [h["x-routy-limit"], h["x-routy-analysed"], h["x-routy-environment"]];

  it("C17 step 8: limit 3 → ok, ok, warning, exceeded up to 30, then 429", async () => {
    const t = limited();
    const cloud = await start([t]);
    try {
      const seen: unknown[][] = [];
      for (let n = 1; n <= 31; n++) {
        const stream = n % 2 === 0; // the headers are on streamed and plain answers alike
        const res = await cloud.chat(t, { model: "gpt-big", stream }, { "x-routy-session-id": "agent-1" });
        seen.push([n, res.statusCode, ...limitHeaders(res.headers), res.headers["x-routy-routing-mode"]]);
        if (n === 31) {
          expect(res.json().error).toEqual(
            expect.objectContaining({
              type: "rate_limit_error",
              code: "plan_limit_exceeded",
              message: `This project sent 31 requests today, 10× its daily limit of 3. Requests resume at 00:00 UTC (05:30 IST). Upgrade at ${APP_URL}/billing`,
            }),
          );
          expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
        }
      }
      expect(seen).toEqual([
        [1, 200, "ok", "true", "development", "shadow"],
        [2, 200, "ok", "true", "development", "shadow"],
        [3, 200, "warning", "true", "development", "shadow"],
        ...Array.from({ length: 27 }, (_, i) => [i + 4, 200, "exceeded", "false", "development", undefined]),
        [31, 429, "blocked", "false", "development", undefined],
      ]);
      expect(cloud.calls).toHaveLength(30); // the blocked one never reached the provider
      await cloud.settle();
      await cloud.usage.flush();

      // Over the limit: no per-request row and no decision, but tokens and cost are counted.
      expect([await count("inference_requests", t), await count("routing_decisions", t)]).toEqual([3, 3]);
      const row = await usageRow(t);
      expect(row).toMatchObject({ requests: 31, analysed: 3, unanalysed: 27, blocked: 1, input: 30_000 });
      expect(row!["cost"]).toBeCloseTo(30 * 0.013, 9);
      const [session] = await cloudDb.gateway.sql`select request_count from routing_sessions where session_id = ${`${t.row.environment_id}:agent-1`}`;
      expect(session!["request_count"]).toBe(3);

      const events = await cloudDb.gateway.sql<{ kind: string }[]>`select kind from project_limit_events where project_id = ${t.row.project_id} order by occurred_at, kind desc`;
      expect(events.map((e) => e.kind)).toEqual(["warning", "exceeded", "blocked"]);
      const [key] = await cloudDb.gateway.sql`select requests::int, project_id, last_used_at > now() - interval '1 minute' as recent from api_key_usage_daily where key_id = ${t.row.key_id}`;
      expect(key).toEqual({ requests: 31, project_id: t.row.project_id, recent: true });
    } finally {
      await cloud.app.close();
    }

    // A restart keeps the count: the project is still blocked.
    const restarted = await start([t]);
    try {
      const res = await restarted.chat(t, { model: "gpt-big" });
      expect([res.statusCode, res.headers["x-routy-limit"]]).toEqual([429, "blocked"]);
      expect(res.json().error.message).toContain("sent 32 requests today");
    } finally {
      await restarted.app.close();
    }
    expect((await usageRow(t))!["blocked"]).toBe(2); // flushed on close
  });

  it("counts every authenticated request whatever its outcome, over all environments; not /v1/models", async () => {
    const dev = limited();
    const prod = limited({ project_id: dev.row.project_id, environment: "production" });
    const cloud = await start([dev, prod]);
    try {
      expect((await cloud.chat(dev, { model: "no-such-provider/x" })).statusCode).toBe(200); // the only credential serves it
      const invalid = await cloud.chat(prod, { model: 42 });
      expect([invalid.statusCode, ...limitHeaders(invalid.headers)]).toEqual([400, "ok", "true", "production"]);
      await cloud.app.inject({ method: "GET", url: "/v1/models", headers: { authorization: `Bearer ${dev.key}` } });
      await cloud.app.inject({ method: "POST", url: "/v1/messages/count_tokens", headers: { authorization: `Bearer ${dev.key}` }, payload: { model: "gpt-big", messages: [{ role: "user", content: "hi" }] } });
      expect((await cloud.chat(dev, { model: "gpt-big" })).headers["x-routy-limit"]).toBe("warning"); // n = 3
      // Auto on Free is refused in every state, and the order of checks is C10's.
      const auto = await cloud.chat(dev, { model: "auto" });
      expect([auto.statusCode, auto.json().error.code, auto.headers["x-routy-limit"]]).toEqual([403, "plan_feature_unavailable", "exceeded"]);
    } finally {
      await cloud.app.close();
    }
    expect([(await usageRow(dev))!["requests"], (await usageRow(prod))!["requests"]]).toEqual([3, 1]);
  });

  it("Pro over an admin-set limit: auto is still routed, without rows; the spend cap still applies", async () => {
    const t = limited({ effective_plan: "pro", daily_request_limit: 1, strategy: "cheapest", daily_spend_cap_usd: "0.01" }, ["openai", "anthropic"]);
    const cloud = await start([t]);
    try {
      await cloud.chat(t, { model: "gpt-small" });
      const auto = await cloud.chat(t, { model: "auto" });
      expect([auto.statusCode, auto.headers["x-routy-model"], ...limitHeaders(auto.headers)]).toEqual([200, "gpt-small", "exceeded", "false", "development"]);
      expect(auto.headers["x-routy-decision-id"]).toBeUndefined();
      expect((await cloud.chat(t, { model: "gpt-big" })).statusCode).toBe(200); // reaches the cap
      const capped = await cloud.chat(t, { model: "gpt-small" });
      expect([capped.json().error.code, capped.headers["x-routy-limit"]]).toEqual(["daily_spend_cap_reached", "exceeded"]);
      await cloud.settle();
      expect([await count("inference_requests", t), await count("routing_decisions", t)]).toEqual([1, 1]);
    } finally {
      await cloud.app.close();
    }
  });

  it("proxied requests are outside the limit, count on their own, and are refused once blocked", async () => {
    const t = limited({ daily_request_limit: 1 });
    const cloud = await start([t]);
    const embed = () => cloud.app.inject({ method: "POST", url: "/v1/embeddings", headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" }, payload: { input: "x" } });
    try {
      for (let i = 0; i < 15; i++) expect((await embed()).statusCode).toBe(200);
      expect((await cloud.chat(t, { model: "gpt-big" })).headers["x-routy-limit"]).toBe("warning"); // still n = 1
      for (let i = 0; i < 10; i++) await cloud.chat(t, { model: "gpt-big" });
      const refused = await embed();
      expect([refused.statusCode, refused.json().error.code, refused.headers["x-routy-limit"]]).toEqual([429, "plan_limit_exceeded", "blocked"]);
    } finally {
      await cloud.app.close();
    }
    expect(await usageRow(t)).toMatchObject({ requests: 11, proxied: 15, blocked: 1 });
    const [key] = await cloudDb.gateway.sql`select requests::int from api_key_usage_daily where key_id = ${t.row.key_id}`;
    expect(key).toEqual({ requests: 11 });
  });

  it("two instances share the count within a flush", async () => {
    const t = limited();
    const counters = [1, 2].map(() => new UsageCounter({ sql: cloudDb.gateway.sql, logger: pino({ level: "silent" }), flushMs: 60_000 }));
    const [one, two] = [await start([t], counters[0]), await start([t], counters[1])];
    try {
      for (const app of [one, two]) await app.chat(t, { model: "gpt-big" });
      for (const c of counters) await c!.flush();
      expect((await two.chat(t, { model: "gpt-big" })).headers["x-routy-limit"]).toBe("warning"); // n = 3 over both
    } finally {
      await one.app.close();
      await two.app.close();
    }
  });

  it("a limit never applies to a request that can't be counted (too many projects held)", async () => {
    const lines: string[] = [];
    const counter = new UsageCounter({ sql: cloudDb.gateway.sql, logger: pino({ level: "warn" }, { write: (s: string) => void lines.push(s) }), flushMs: 60_000, maxProjects: 1 });
    const scope = () => ({ projectId: randomUUID(), environmentId: randomUUID(), keyId: randomUUID(), dailyRequestLimit: 1 });
    expect(counter.countRequest(scope()).state).toBe("warning");
    expect(counter.countRequest(scope())).toEqual({ n: 0, state: "ok" });
    expect(lines.join("")).toContain("a request was not counted");
  });
});
