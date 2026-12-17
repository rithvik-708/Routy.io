import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ProjectStats } from "../../src/cloud/project-stats.js";
import { createDatabase, type DatabaseHandle } from "../../src/database/client.js";
import { inferenceRequests, routingDecisions } from "../../src/database/schema.js";
import { PostgresRoutingStats } from "../../src/observability/routing-stats.postgres.js";

// GW-4 isolation item 3: cut-off rates, success rates and output lengths per project.

const url = process.env["TEST_DATABASE_URL"];
const MODEL = "gpt-5.4-mini";

describe.skipIf(!url)("routing stats per project (PostgreSQL)", () => {
  let db: DatabaseHandle;
  const [good, bad, idle] = [randomUUID(), randomUUID(), randomUUID()];
  const opts = { windowHours: 168, refreshMs: 60_000, minSamples: 5 };

  beforeAll(async () => {
    db = createDatabase(url!, { max: 2 });
    await db.sql`truncate table inference_requests, routing_decisions`;
    const now = new Date();
    const rows = (projectId: string, n: number, failed: number) =>
      Array.from({ length: n }, (_, i) => {
        const error = i < failed;
        return {
          requestId: `req_${randomUUID()}`,
          requestedModel: MODEL,
          resolvedModel: MODEL,
          streaming: false,
          status: error ? ("error" as const) : ("success" as const),
          httpStatus: error ? 502 : 200,
          errorCode: error ? "provider_unavailable" : null,
          requestHadTools: true,
          finishReason: projectId === bad && !error ? "length" : "stop",
          usageSource: "provider" as const,
          inputTokens: 10,
          outputTokens: 20,
          latencyMs: projectId === bad ? 9_000 : 100,
          generationMs: projectId === bad ? 9_000 : 100,
          costStatus: "estimated" as const,
          startedAt: now,
          createdAt: now,
          projectId,
        };
      });
    const all = [...rows(good, 10, 0), ...rows(bad, 10, 8)];
    await db.db.insert(inferenceRequests).values(all);
    await db.db.insert(routingDecisions).values([
      ...all.map((r) => ({ decisionId: `rd_${randomUUID()}`, requestId: r.requestId, mode: "shadow" as const, strategy: "balanced", taskCategory: "coding", inferenceStatus: r.status, projectId: r.projectId })),
      // A discarded cut-off of the bad project: only a fallback step records it.
      {
        decisionId: `rd_${randomUUID()}`,
        requestId: `req_${randomUUID()}`,
        mode: "intelligent" as const,
        strategy: "balanced",
        taskCategory: "coding",
        inferenceStatus: "success" as const,
        fallbackOccurred: true,
        fallbackChain: [{ fromModel: MODEL, toModel: "other", errorCode: "provider_timeout", errorKind: "timeout", latencyMs: 30_000 }],
        projectId: bad,
      },
    ]);
  });
  afterAll(async () => {
    await db.sql`truncate table inference_requests, routing_decisions`;
    await db.close();
  });

  it("one project's failures and cut-offs never appear in another's", async () => {
    const statsOf = async (projectId: string | undefined) => {
      const s = new PostgresRoutingStats(db, pino({ level: "silent" }), { ...opts, ...(projectId ? { projectId } : {}) });
      await s.refresh();
      return s.snapshot();
    };
    const g = await statsOf(good);
    expect(g.models.get(MODEL)).toMatchObject({ sampleCount: 10, successRate: 1, latencyP50Ms: 100, truncation: { rate: 0 } });
    const b = await statsOf(bad);
    expect(b.models.get(MODEL)).toMatchObject({ sampleCount: 11, latencyP50Ms: 9_000 });
    expect(b.models.get(MODEL)!.successRate).toBeCloseTo(2 / 11);
    // Below minSamples in the idle project: nothing, so routing uses the tier priors.
    expect((await statsOf(idle)).models.size).toBe(0);
    // Selfhosted: every row, as before.
    expect((await statsOf(undefined)).models.get(MODEL)!.sampleCount).toBe(21);
  });

  it("refreshes on demand, in the background, without a timer", async () => {
    const created: string[] = [];
    const stats = new ProjectStats((projectId) => {
      created.push(projectId);
      return new PostgresRoutingStats(db, pino({ level: "silent" }), { ...opts, projectId, onDemand: true });
    }, 2);
    const source = stats.for(good);
    expect(source.snapshot().models.size).toBe(0); // the caller never waits
    await vi.waitFor(() => expect(source.snapshot().models.get(MODEL)?.sampleCount).toBe(10));
    expect(stats.for(good)).toBe(source);
    stats.for(bad);
    stats.for(idle); // over the cap: the least recently used (good) is forgotten
    expect(stats.size).toBe(2);
    stats.for(good);
    expect(created).toEqual([good, bad, idle, good]);
    await stats.stop();
  });
});
