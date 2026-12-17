import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CloudRetention } from "../../src/cloud/cloud-retention.js";
import { apiKeyUsageDaily, inferenceRequests, projectLimitEvents, projectPurges, projectUsageDaily, qualityChecks, routingDecisions, routingSessions } from "../../src/database/schema.js";
import { createCloudDatabase, type CloudDatabase } from "../helpers/cloud-db.js";

// GW-8 (contract C14) on Postgres as routy_gateway: retention by plan, purges, and what must never be deleted.

const url = process.env["TEST_DATABASE_URL"];
const NOW = new Date("2026-12-27T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const TABLES = ["inference_requests", "routing_decisions", "quality_checks", "routing_sessions", "project_usage_daily", "project_limit_events", "api_key_usage_daily"] as const;

describe.skipIf(!url)("cloud retention (PostgreSQL)", () => {
  let db: CloudDatabase;
  const lines: string[] = [];
  const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
  beforeAll(async () => {
    db = await createCloudDatabase(url!, "routy_cloud_retention_test");
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    lines.length = 0;
    for (const t of [...TABLES, "project_purges"]) await db.gateway.sql`truncate table ${db.gateway.sql(t)}`;
    await db.dashboard`delete from control.orgs`;
  });

  const project = async (plan: "free" | "pro" | "enterprise", deleted = false): Promise<string> => {
    const [org] = await db.dashboard<{ id: string }[]>`insert into control.orgs (name, plan) values ('o', ${plan}) returning id`;
    const [p] = await db.dashboard<{ id: string }[]>`
      insert into control.projects (org_id, name, slug, deleted_at) values (${org!.id}, 'p', 'p', ${deleted ? NOW.toISOString() : null}) returning id`;
    return p!.id;
  };
  /** One row in every table for each age; sessions ended at that age, plus one still active. */
  const fill = async (projectId: string, ages: number[]) => {
    const orm = db.gateway.db;
    const environmentId = randomUUID();
    const common = { projectId, environmentId, apiKeyId: randomUUID() };
    for (const age of ages) {
      const at = daysAgo(age);
      const day = at.toISOString().slice(0, 10);
      const requestId = `req_${randomUUID()}`;
      await orm.insert(inferenceRequests).values({ ...common, requestId, requestedModel: "m", streaming: false, status: "success", httpStatus: 200, usageSource: "unavailable", latencyMs: 1, costStatus: "usage_unavailable", startedAt: at, createdAt: at });
      await orm.insert(routingDecisions).values({ ...common, decisionId: `rd_${randomUUID()}`, requestId, mode: "shadow", strategy: "balanced", inferenceStatus: "success", createdAt: at });
      await orm.insert(qualityChecks).values({ ...common, requestId, modelId: "m", baselineModelId: "b", judgeModelId: "j", category: "coding", score: 5, passed: true, rubricVersion: "1", createdAt: at });
      await orm.insert(routingSessions).values({ ...common, sessionId: `${environmentId}:${randomUUID()}`, source: "routy_header", status: "expired", createdAt: at, lastActivityAt: at, expiresAt: at, endedAt: at });
      await orm.insert(projectUsageDaily).values({ projectId, environmentId, day, requests: 1 });
      await orm.insert(projectLimitEvents).values({ projectId, day, kind: "warning" });
      await orm.insert(apiKeyUsageDaily).values({ keyId: common.apiKeyId, projectId, day, requests: 1, lastUsedAt: at });
    }
    const old = daysAgo(1000);
    await orm.insert(routingSessions).values({ ...common, sessionId: `${environmentId}:active`, source: "routy_header", status: "active", createdAt: old, lastActivityAt: NOW, expiresAt: NOW });
  };
  const counts = async (projectId: string) => {
    const out: Record<string, number> = {};
    for (const t of TABLES) out[t] = (await db.gateway.sql<{ n: number }[]>`select count(*)::int as n from ${db.gateway.sql(t)} where project_id = ${projectId}`)[0]!.n;
    return out;
  };
  const all = (n: number) => Object.fromEntries(TABLES.map((t) => [t, n]));
  const AGES = [1, 8, 91, 366, 401];

  it("keeps per-request rows 7, 90 or 365 days by plan, and aggregates 400", async () => {
    const [free, pro, enterprise] = [await project("free"), await project("pro"), await project("enterprise")];
    for (const p of [free, pro, enterprise]) await fill(p, AGES);
    const result = await new CloudRetention(db.gateway, logger, { batchSize: 2 }).run(NOW);
    const expected = (kept: number) => ({
      inference_requests: kept,
      routing_decisions: kept,
      quality_checks: kept,
      routing_sessions: kept + 1, // the active one is never deleted by age
      project_usage_daily: 4,
      project_limit_events: 4,
      api_key_usage_daily: 4,
    });
    expect(await counts(free)).toEqual(expected(1));
    expect(await counts(pro)).toEqual(expected(2));
    expect(await counts(enterprise)).toEqual(expected(3));
    expect(result).toEqual({ purged: [], expired: 4 * (4 + 3 + 2), aggregates: 9 });
  });

  it("deletes everything of deleted, hard-deleted and purge-requested projects, and nothing of the others", async () => {
    const [live, deleted, requested] = [await project("pro"), await project("pro", true), await project("pro")];
    const hardDeleted = randomUUID(); // not in control any more
    for (const p of [live, deleted, requested, hardDeleted]) await fill(p, [1, 2, 3]);
    await db.gateway.db.insert(projectPurges).values([{ projectId: requested }, { projectId: deleted }]);

    const retention = new CloudRetention(db.gateway, logger, { batchSize: 2 });
    const result = await retention.run(NOW);
    expect([...result.purged].sort()).toEqual([deleted, requested, hardDeleted].sort());
    for (const p of [deleted, requested, hardDeleted]) expect(await counts(p)).toEqual(all(0));
    expect(await counts(live)).toEqual({ ...all(3), routing_sessions: 4 });
    expect((await db.gateway.sql`select count(*)::int as n from project_purges where done_at is null`)[0]!["n"]).toBe(0);

    // A request that was still running wrote its row after the purge: the next run takes it.
    await fill(deleted, [0]);
    expect((await retention.run(NOW)).purged).toEqual([deleted]);
    expect(await counts(deleted)).toEqual(all(0));
    expect((await retention.run(NOW)).purged).toEqual([]);
  });

  it("a purge larger than one run goes on in the next, and is only then done", async () => {
    const big = await project("pro", true);
    await fill(big, [1, 2, 3]);
    await db.gateway.db.insert(projectPurges).values({ projectId: big });
    const retention = new CloudRetention(db.gateway, logger, { batchSize: 1, maxBatches: 2 });
    const open = async () => (await db.gateway.sql`select done_at is null as open from project_purges where project_id = ${big}`)[0]!["open"];
    expect((await retention.run(NOW)).purged).toEqual([]);
    expect(await open()).toBe(true);
    for (let i = 0; i < 4 && (await open()); i++) await retention.run(NOW);
    expect(await open()).toBe(false);
    expect(await counts(big)).toEqual(all(0));
  });

  it("never treats an empty or unreadable control schema as every project being gone", async () => {
    const orphan = randomUUID();
    await fill(orphan, [1]);
    expect((await new CloudRetention(db.gateway, logger).run(NOW)).purged).toEqual([]); // control.projects is empty
    expect((await counts(orphan))["inference_requests"]).toBe(1);
    expect(lines.join("")).toContain("control.projects is empty or unreadable");

    // Row level security without the gateway's policy: the query succeeds and sees nothing.
    const live = await project("pro");
    await fill(live, [1]);
    await db.dashboard`drop policy gateway_read on control.projects`;
    try {
      expect((await new CloudRetention(db.gateway, logger).run(NOW)).purged).toEqual([]);
      expect((await counts(live))["inference_requests"]).toBe(1);
    } finally {
      await db.dashboard`create policy gateway_read on control.projects for select to routy_gateway using (true)`;
    }
  });

  it("never throws when the database is down", async () => {
    // Only queries fail; sql("name") builds an identifier and is not a query.
    const down = ((first: unknown) => (typeof first === "string" ? first : Promise.reject(new Error("down")))) as never;
    const result = await new CloudRetention({ ...db.gateway, sql: down }, logger).run(NOW);
    expect(result).toEqual({ purged: [], expired: 0, aggregates: 0 });
    expect(lines.filter((l) => l.includes("will retry on the next run"))).toHaveLength(3);
  });
});
