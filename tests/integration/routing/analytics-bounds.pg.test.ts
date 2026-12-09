import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RoutingAnalyticsService } from "../../../src/analytics/routing-analytics.service.js";
import { SessionAnalyticsService } from "../../../src/analytics/session-analytics.service.js";
import { createDatabase, type DatabaseHandle } from "../../../src/database/client.js";

const url = process.env["TEST_DATABASE_URL"];

describe.skipIf(!url)("admin analytics bounds and cache (D-29, PostgreSQL)", () => {
  let db: DatabaseHandle;
  const insert = (id: string, model: string, mode = "intelligent", category: string | null = "coding") => db.sql`
    insert into routing_decisions (decision_id, request_id, mode, strategy, selected_model, selected_provider, task_category, complexity, inference_status)
    values (${id}, ${id}, ${mode}, 'balanced', ${model}, 'p', ${category}, 'low', 'success')`;

  beforeAll(async () => {
    db = createDatabase(url!);
    await db.sql`truncate table routing_decisions, routing_sessions`;
    await insert("a1", "m-a");
    await insert("a2", "m-a");
    await insert("b1", "m-b", "shadow", null);
  });
  afterAll(async () => db?.close());

  it("computes every distribution from one GROUPING SETS scan, with the mode filter applied", async () => {
    const svc = new RoutingAnalyticsService(db, { cacheTtlMs: 0 });
    const all = await svc.summary({});
    expect(all.total_decisions).toBe(3);
    expect(all.model_selection).toEqual([{ key: "m-a", count: 2 }, { key: "m-b", count: 1 }]);
    expect(all.task_categories).toEqual([{ key: "coding", count: 2 }, { key: null, count: 1 }]);
    expect(all.strategies).toEqual([{ key: "balanced", count: 3 }]);
    const shadow = await svc.summary({ mode: "shadow" });
    expect(shadow.total_decisions).toBe(1);
    expect(shadow.model_selection).toEqual([{ key: "m-b", count: 1 }]);
  });

  it("serves repeat calls from the cache within the TTL", async () => {
    const svc = new RoutingAnalyticsService(db);
    expect((await svc.summary({})).total_decisions).toBe(3);
    await insert("a3", "m-a");
    expect((await svc.summary({})).total_decisions).toBe(3); // cached
    expect((await new RoutingAnalyticsService(db, { cacheTtlMs: 0 }).summary({})).total_decisions).toBe(4);
  });

  it("rejects a window over 90 days", async () => {
    const until = new Date();
    const since = new Date(until.getTime() - 91 * 86_400_000);
    await expect(new RoutingAnalyticsService(db).models({ since, until })).rejects.toMatchObject({ status: 400 });
    await expect(new SessionAnalyticsService(db).summary({ since, until })).rejects.toMatchObject({ status: 400 });
  });

  it("session summary distributions report missing values as 'none'", async () => {
    await db.sql`
      insert into routing_sessions (session_id, source, status, last_activity_at, expires_at, affinity_mode, current_model)
      values ('s1', 'routy_header', 'active', now(), now() + interval '1 hour', 'adaptive', null),
             ('s2', 'routy_header', 'active', now(), now() + interval '1 hour', 'adaptive', 'm-a')`;
    const s = await new SessionAnalyticsService(db, { cacheTtlMs: 0 }).summary({});
    expect(s.total_sessions).toBe(2);
    expect(s.affinity).toEqual([{ key: "adaptive", count: 2 }]);
    expect(s.current_models).toEqual([{ key: "m-a", count: 1 }, { key: "none", count: 1 }]);
  });
});
