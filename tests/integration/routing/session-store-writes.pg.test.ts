import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../../../src/database/client.js";
import { PostgresSessionStore } from "../../../src/core/sessions/session-store.postgres.js";
import type { SessionState } from "../../../src/core/sessions/session.types.js";

const url = process.env["TEST_DATABASE_URL"];

function newState(id: string): SessionState {
  const now = new Date();
  return {
    sessionId: id, source: "routy_header", status: "active", generation: 1, createdAt: now, lastActivityAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000), endedAt: null, endReason: null,
    initialRouting: { strategy: "balanced", affinity: "adaptive", constraints: [] }, currentStrategy: "balanced",
    affinityMode: "adaptive", currentModel: "a", currentProvider: "p", currentModelSince: 1, currentPhase: null,
    affinity: { anchorComplexity: null, lastSwitchAt: null }, requestCount: 1, completedCount: 0, autoRequestCount: 0,
    modelSwitches: 0, forcedSwitches: 0, errorCount: 0, fallbackCount: 0, toolCallCount: 0, totalInputTokens: 0,
    totalOutputTokens: 0, totalReasoningTokens: 0, totalLatencyMs: 0,
    modelHistory: [{ model: "a", provider: "p", fromRequest: 1, toRequest: 1, requests: 1, errors: 0 }],
    recent: [], taskMetadata: null, version: 1,
  } as SessionState;
}

describe.skipIf(!url)("session store writes and index set (D-35, PostgreSQL)", () => {
  let db: DatabaseHandle;
  beforeAll(async () => {
    db = createDatabase(url!);
    await db.sql`truncate table routing_sessions`;
  });
  afterAll(async () => db?.close());

  it("updates in place: changed columns land, unchanged JSONB is kept, older versions never win", async () => {
    const store = new PostgresSessionStore(db);
    const s = newState("w-1");
    await store.save(structuredClone(s));

    s.version = 2;
    s.completedCount = 1;
    s.recent = [{ requestNumber: 1, mode: "intelligent", model: "a", ok: true } as never];
    await store.save(structuredClone(s));
    let row = (await store.load("w-1"))!;
    expect(row).toMatchObject({ version: 2, completedCount: 1, modelHistory: s.modelHistory });
    expect(row.recent).toHaveLength(1);

    s.version = 3;
    s.modelHistory = [...s.modelHistory, { model: "b", provider: "p", fromRequest: 2, toRequest: 2, requests: 1, errors: 0 }];
    s.currentModel = "b";
    await store.save(structuredClone(s));
    row = (await store.load("w-1"))!;
    expect(row.modelHistory.map((m) => m.model)).toEqual(["a", "b"]);
    expect(row.currentModel).toBe("b");

    await store.save({ ...structuredClone(s), version: 2, currentModel: "stale" });
    expect((await store.load("w-1"))!.currentModel).toBe("b");
  });

  it("does not remember a snapshot the version guard refused", async () => {
    const a = new PostgresSessionStore(db);
    const b = new PostgresSessionStore(db); // another instance
    const s = newState("w-3");
    await a.save(structuredClone(s));
    await b.save({ ...structuredClone(s), version: 3, taskMetadata: { owner: "b" } });
    await a.save({ ...structuredClone(s), version: 2 }); // stale: refused
    await a.save({ ...structuredClone(s), version: 4, taskMetadata: null });
    const [row] = await db.sql`select version, task_metadata from routing_sessions where session_id = 'w-3'`;
    expect(row).toMatchObject({ version: 4, task_metadata: null });
  });

  it("falls back to a full upsert when the row is gone", async () => {
    const store = new PostgresSessionStore(db);
    const s = newState("w-2");
    await store.save(structuredClone(s));
    await db.sql`delete from routing_sessions where session_id = 'w-2'`;
    s.version = 2;
    await store.save(structuredClone(s));
    expect((await store.load("w-2"))!.version).toBe(2);
  });

  it("keeps only the indexes queries use, with fillfactor 80 on sessions", async () => {
    const idx = await db.sql`select tablename, indexname from pg_indexes where tablename in ('inference_requests', 'routing_sessions') order by 1, 2`;
    const names = idx.map((r) => `${r["tablename"]}.${r["indexname"]}`);
    expect(names).not.toContain("inference_requests.inference_requests_status_created_idx");
    expect(names).not.toContain("routing_sessions.routing_sessions_status_activity_idx");
    expect(names).toContain("routing_sessions.routing_sessions_active_expires_idx");
    expect(names).toContain("routing_sessions.routing_sessions_ended_idx");
    const [t] = await db.sql`select reloptions from pg_class where relname = 'routing_sessions'`;
    expect(t!["reloptions"]).toContain("fillfactor=80");
  });
});
