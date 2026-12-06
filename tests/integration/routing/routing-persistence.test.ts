import { eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RoutingAnalyticsService } from "../../../src/analytics/routing-analytics.service.js";
import { createDatabase, type DatabaseHandle } from "../../../src/database/client.js";
import { routingDecisions } from "../../../src/database/schema.js";
import { PostgresRoutingTelemetrySink } from "../../../src/observability/routing-telemetry.service.js";
import { PostgresRoutingStats } from "../../../src/observability/routing-stats.postgres.js";
import { PostgresTelemetrySink } from "../../../src/observability/telemetry.service.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

const url = process.env["TEST_DATABASE_URL"];
const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};

describe.skipIf(!url)("routing telemetry persistence and analytics (PostgreSQL)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  let db: DatabaseHandle;
  const admin = { authorization: `Bearer ${TEST_KEY}` };

  beforeAll(async () => {
    db = createDatabase(url!);
    await db.sql`truncate table inference_requests, routing_decisions`;
    upstream = await startMockUpstream();
    app = await startTestApp({
      upstreamUrl: upstream.url,
      routing: ROUTING,
      sink: new PostgresTelemetrySink(db),
      routingSink: new PostgresRoutingTelemetrySink(db),
      analytics: new RoutingAnalyticsService(db),
    });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
    await db?.close();
  });

  const flush = async () => {
    await app.telemetry.flush();
    await app.routingTelemetry.flush();
  };

  it("persists intelligent, shadow, fallback and not-executed decisions with derived data only", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ usage: { prompt_tokens: 1000, completion_tokens: 500 } })));
    const auto = await post(app, { model: "auto", messages: [{ role: "user", content: "TopSecretPrompt: what is 2+2?" }] });
    expect(auto.status).toBe(200);
    const shadow = await post(app, { model: "oai-test", messages: [{ role: "user", content: "hello" }], routing: { mode: "shadow" } });
    expect(shadow.status).toBe(200);
    upstream.setHandlers(
      (_r, res) => sendJson(res, 503, {}),
      (_r, res) => sendJson(res, 200, completion({})),
    );
    expect((await post(app, { model: "auto", messages: [{ role: "user", content: "hi" }] })).status).toBe(200);
    expect((await post(app, { model: "auto", messages: [{ role: "user", content: "hi" }], routing: { excluded_providers: ["nvidia-nim", "openai"] } })).status).toBe(400);
    await flush();

    const rows = await db.db.select().from(routingDecisions).orderBy(routingDecisions.id);
    expect(rows).toHaveLength(4);
    const [a, s, f, n] = rows;
    expect(a).toMatchObject({
      requestId: auto.headers.get("x-request-id"),
      decisionId: auto.headers.get("x-routy-decision-id"),
      mode: "intelligent",
      requestedModel: "auto",
      selectedModel: "nim-test",
      selectedProvider: "nvidia-nim",
      executedModel: "nim-test",
      inferenceStatus: "success",
      inputTokens: 1000,
      outputTokens: 500,
      costKnown: true,
      costStatus: "estimated",
    });
    expect(a!.actualCostUsd).toBeCloseTo(0.002, 10);
    expect(a!.estimatedCostUsd).toBeGreaterThan(0);
    expect(a!.decisionLatencyMs).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(a!.candidates)).toBe(true);
    expect(JSON.stringify(a)).not.toContain("TopSecretPrompt");

    expect(s).toMatchObject({ mode: "shadow", executedModel: "oai-test", selectedModel: "nim-test", shadowAgreement: false });
    expect(f).toMatchObject({ fallbackOccurred: true, selectedModel: "nim-test", executedModel: "oai-test" });
    expect(f!.fallbackChain).toEqual([{ fromModel: "nim-test", toModel: "oai-test", errorCode: "provider_unavailable", errorKind: "unavailable" }]);
    expect(n).toMatchObject({ inferenceStatus: "not_executed", routingError: "no_eligible_model", selectedModel: null, httpStatus: 400 });

    // Inference rows link back to their decision.
    const inf = await db.sql`select metadata from inference_requests where request_id = ${auto.headers.get("x-request-id")!}`;
    expect(inf[0]!["metadata"]).toMatchObject({ routing: { decisionId: a!.decisionId, mode: "intelligent" } });
    const one = await db.db.select().from(routingDecisions).where(eq(routingDecisions.decisionId, a!.decisionId));
    expect(one).toHaveLength(1);
  });

  it("serves analytics: summary, per-model and paginated decision history", async () => {
    const summary = (await (await fetch(`${app.baseUrl}/v1/analytics/routing/summary`, { headers: admin })).json()) as any;
    expect(summary.total_decisions).toBe(4);
    expect(summary.by_mode).toEqual({ intelligent: 3, shadow: 1 });
    expect(summary.inference_outcomes).toEqual({ success: 3, error: 0, not_executed: 1 });
    expect(summary.fallback_rate).toBeCloseTo(0.25);
    expect(summary.shadow.compared).toBe(1);
    expect(summary.shadow.agreement_rate).toBe(0);
    expect(summary.model_selection.find((m: any) => m.key === "nim-test").count).toBe(3);
    expect(summary.decision_latency_ms.p95).not.toBeNull();

    const shadowOnly = (await (await fetch(`${app.baseUrl}/v1/analytics/routing/summary?mode=shadow`, { headers: admin })).json()) as any;
    expect(shadowOnly.total_decisions).toBe(1);

    const models = (await (await fetch(`${app.baseUrl}/v1/analytics/routing/models`, { headers: admin })).json()) as any;
    expect(models.data.map((m: any) => m.model)).toEqual(expect.arrayContaining(["nim-test", "oai-test"]));

    const page1 = (await (await fetch(`${app.baseUrl}/v1/analytics/routing/decisions?limit=3`, { headers: admin })).json()) as any;
    expect(page1.data).toHaveLength(3);
    expect(page1.has_more).toBe(true);
    const page2 = (await (await fetch(`${app.baseUrl}/v1/analytics/routing/decisions?limit=3&cursor=${page1.next_cursor}`, { headers: admin })).json()) as any;
    expect(page2.data).toHaveLength(1);
    expect(page2.has_more).toBe(false);
    const ids = [...page1.data, ...page2.data].map((d: any) => d.id);
    expect(new Set(ids).size).toBe(4);
    expect(page1.data[0]).not.toHaveProperty("features");

    expect((await fetch(`${app.baseUrl}/v1/analytics/routing/decisions?limit=1000`, { headers: admin })).status).toBe(400);
    expect((await fetch(`${app.baseUrl}/v1/analytics/routing/decisions?since=yesterday`, { headers: admin })).status).toBe(400);
  });

  it("precomputes historical stats from telemetry with one refresh (no per-request queries)", async () => {
    const stats = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 1, refreshMs: 60_000 });
    expect(stats.snapshot().models.size).toBe(0);
    await stats.refresh();
    const snap = stats.snapshot();
    const nim = snap.models.get("nim-test")!;
    expect(nim.sampleCount).toBeGreaterThanOrEqual(2);
    expect(nim.successRate).toBeLessThan(1); // the 503 counts as a provider failure
    expect(nim.latencyP50Ms).toBeGreaterThanOrEqual(0);
    expect(snap.outputTokens.size).toBeGreaterThan(0);
    await stats.stop();
  });
});
