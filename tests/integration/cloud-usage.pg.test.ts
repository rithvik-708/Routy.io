import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UsageCounter } from "../../src/cloud/usage-counter.js";
import { PostgresSessionStore } from "../../src/core/sessions/session-store.postgres.js";
import { PostgresRoutingTelemetrySink } from "../../src/observability/routing-telemetry.service.js";
import { PostgresTelemetrySink } from "../../src/observability/telemetry.service.js";
import { answer, makeTenant, startCloudApp, upstreamError } from "../helpers/cloud-app.js";
import { createCloudDatabase, type CloudDatabase } from "../helpers/cloud-db.js";

// GW-4 against Postgres as routy_gateway: daily usage shared between instances, and the privacy scan.

const url = process.env["TEST_DATABASE_URL"];

describe.skipIf(!url)("cloud usage and telemetry (PostgreSQL)", () => {
  let cloudDb: CloudDatabase;
  beforeAll(async () => {
    cloudDb = await createCloudDatabase(url!, "routy_cloud_usage_test");
  }, 60_000);
  afterAll(async () => {
    await cloudDb?.close();
  });

  const counter = (now: () => number, lines: string[] = []) =>
    new UsageCounter({ sql: cloudDb.gateway.sql, logger: pino({ level: "warn" }, { write: (s: string) => void lines.push(s) }), flushMs: 60_000, now });
  const usage = { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 400, costUsd: 0.25, analysed: true };

  it("adds up across instances, restarts and the UTC day change", async () => {
    let now = Date.parse("2026-12-17T23:59:50Z");
    const lines: string[] = [];
    const scope = { projectId: randomUUID(), environmentId: randomUUID(), keyId: randomUUID(), dailyRequestLimit: null };
    const [one, two] = [counter(() => now, lines), counter(() => now, lines)];
    for (const c of [one, two]) {
      await c.ready(scope);
      c.countRequest(scope);
      c.addUsage(scope, usage);
    }
    expect([one.spentToday(scope), two.spentToday(scope)]).toEqual([0.25, 0.25]);
    await one.flush();
    await two.flush(); // writes its own and reads the total
    expect(two.spentToday(scope)).toBe(0.5);
    await one.flush();
    expect(one.spentToday(scope)).toBe(0.5);

    // A restarted instance reads the total before its first decision.
    const restarted = counter(() => now, lines);
    await restarted.ready(scope);
    expect(restarted.spentToday(scope)).toBe(0.5);

    // Counted before midnight, written after: still the old day. The new day starts at zero.
    one.countRequest(scope);
    now = Date.parse("2026-12-18T00:00:05Z");
    expect(one.spentToday(scope)).toBe(0);
    await one.ready(scope);
    one.countRequest(scope);
    await one.stop();
    const rows = await cloudDb.gateway.sql`
      select day::text, requests::int, analysed_requests::int, input_tokens::int, output_tokens::int, cached_input_tokens::int, cost_usd::float8
      from project_usage_daily where project_id = ${scope.projectId} order by day`;
    expect(rows.map((r) => Object.values(r))).toEqual([
      ["2026-12-17", 3, 3, 2000, 200, 800, 0.5],
      ["2026-12-18", 1, 1, 0, 0, 0, 0],
    ]);
    expect(lines).toEqual([]);
  });

  it("a failed write keeps the counts for the next flush, without double counting", async () => {
    const scope = { projectId: randomUUID(), environmentId: randomUUID(), keyId: randomUUID(), dailyRequestLimit: null };
    const lines: string[] = [];
    let fail = true;
    const real = cloudDb.gateway.sql;
    // Fails inside the transaction, after the first table was written: nothing of it may stay.
    const flaky = Object.assign((...args: Parameters<typeof real>) => (fail ? Promise.reject(new Error("connection lost")) : real(...args)), {
      begin: (fn: (tx: typeof real) => Promise<void>) =>
        real.begin(async (tx) => {
          await fn(tx as unknown as typeof real);
          if (fail) throw new Error("connection lost");
        }),
    }) as unknown as typeof real;
    const c = new UsageCounter({ sql: flaky, logger: pino({ level: "warn" }, { write: (s: string) => void lines.push(s) }), flushMs: 60_000 });
    await c.ready(scope);
    c.countRequest(scope);
    c.addUsage(scope, usage);
    await c.flush();
    expect(c.spentToday(scope)).toBe(0.25);
    expect(c.pendingProjects).toBe(1);
    c.countRequest(scope);
    fail = false;
    await c.flush();
    expect([c.spentToday(scope), c.pendingProjects]).toEqual([0.25, 0]);
    const [row] = await real`select requests::int from project_usage_daily where project_id = ${scope.projectId}`;
    expect(row!["requests"]).toBe(2);
    expect(lines.join("")).toContain("counts not written; kept for the next try");
  });

  it("privacy: no key and no message text in any log line or telemetry table", async () => {
    const SECRETS = { prompt: "PrivatePromptText-7c1f", system: "PrivateSystemText-7c1f", tool: "PrivateToolText-7c1f", reply: "PrivateReplyText-7c1f" };
    const t = makeTenant("private", ["openai", "anthropic"]);
    const cloud = await startCloudApp({
      tenants: [t],
      sql: cloudDb.gateway.sql,
      telemetrySink: new PostgresTelemetrySink(cloudDb.gateway),
      routingSink: new PostgresRoutingTelemetrySink(cloudDb.gateway),
      app: { sessionStore: new PostgresSessionStore(cloudDb.gateway) },
    });
    try {
      const messages = [
        { role: "system", content: SECRETS.system },
        { role: "user", content: `${SECRETS.prompt} and my key sk-live-Secret-7c1f` },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "edit", arguments: `{"x":"${SECRETS.tool}"}` } }] },
        { role: "tool", tool_call_id: "c1", content: SECRETS.tool },
      ];
      const tools = [{ type: "function", function: { name: "edit", description: SECRETS.tool, parameters: { type: "object", properties: {} } } }];
      cloud.respond((c) => (c.model === "gpt-small" ? upstreamError(500) : answer(c, SECRETS.reply)));
      const headers = { "x-routy-session-id": "private-session", "x-routy-tag": "privacy" };
      const statuses: number[] = [];
      for (const body of [{ model: "gpt-big" }, { model: "auto" }, { model: "gpt-big", stream: true }, { model: "gpt-small" }, { model: "no-such-model" }]) {
        statuses.push((await cloud.chat(t, { ...body, messages, tools }, headers)).statusCode);
      }
      expect(statuses).toEqual([200, 200, 200, 503, 400]);
      await cloud.settle();
      await cloud.usage.flush();

      const tables = ["inference_requests", "routing_decisions", "routing_sessions", "quality_checks", "project_usage_daily", "project_limit_events", "api_key_usage_daily", "project_purges"];
      const sql = cloudDb.gateway.sql;
      let dump = "";
      for (const table of tables) {
        const rows = await sql<{ row: string }[]>`select to_jsonb(t)::text as row from ${sql(table)} t`;
        dump += rows.map((r) => r.row).join("\n");
      }
      // The scan looked at something: this tenant's rows and session are there.
      expect(dump).toContain(t.row.project_id);
      expect(dump).toContain(`${t.row.environment_id}:private-session`);
      expect((await sql`select count(*)::int as n from inference_requests where project_id = ${t.row.project_id} and api_key_id = ${t.row.key_id} and tag = 'privacy'`)[0]!["n"]).toBe(5);

      const everything = `${dump}\n${cloud.lines.join("\n")}`;
      for (const secret of [...Object.values(SECRETS), "sk-live-Secret-7c1f", t.key, t.providerKeys.openai!, t.providerKeys.anthropic!]) {
        expect(everything.includes(secret), secret.slice(0, 12)).toBe(false);
      }
    } finally {
      await cloud.app.close();
    }
  });
});
