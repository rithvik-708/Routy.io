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
    const fallback = await post(app, { model: "auto", messages: [{ role: "user", content: "hi" }] });
    expect(fallback.status).toBe(200);
    const refused = await post(app, { model: "auto", messages: [{ role: "user", content: "hi" }], routing: { excluded_providers: ["nvidia-nim", "openai"] } });
    expect(refused.status).toBe(400);
    await flush();

    // Decisions are written asynchronously, so insertion (id) order need not match request order.
    const rows = await db.db.select().from(routingDecisions).orderBy(routingDecisions.id);
    expect(rows).toHaveLength(4);
    const byRequest = (r: Response) => rows.find((row) => row.requestId === r.headers.get("x-request-id"));
    const [a, s, f, n] = [byRequest(auto), byRequest(shadow), byRequest(fallback), byRequest(refused)];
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
    expect(f!.fallbackChain).toEqual([{ fromModel: "nim-test", toModel: "oai-test", errorCode: "provider_unavailable", errorKind: "unavailable", latencyMs: expect.any(Number) }]);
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

  it("fits TTFT on prompt size in the stats refresh (R-26)", async () => {
    await db.sql`truncate table inference_requests, routing_decisions`;
    for (const [i, input] of [200, 1_000, 5_000, 20_000, 50_000, 100_000].entries()) {
      const ttft = Math.round(500 + 0.02 * input);
      await db.sql`
        insert into inference_requests (request_id, requested_model, resolved_model, provider_id, streaming, status, http_status,
                                        usage_source, input_tokens, output_tokens, latency_ms, ttft_ms, cost_status, started_at)
        values (${`ttft-${i}`}, 'm', 'ttft-model', 'p', true, 'success', 200, 'provider', ${input}, 300, ${ttft + 2_000}, ${ttft}, 'usage_unavailable', now())`;
    }
    const stats = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 1, refreshMs: 60_000 });
    await stats.refresh();
    const fit = stats.snapshot().models.get("ttft-model")!.ttftByInput!;
    expect(fit.sampleCount).toBe(6);
    expect(fit.interceptMs).toBeCloseTo(500, -1);
    expect(fit.perInputTokenMs).toBeCloseTo(0.02, 3);
    await stats.stop();
  });

  it("uses the recent window for reliability and refreshes the long window only when due (D-25)", async () => {
    await db.sql`truncate table inference_requests, routing_decisions`;
    const row = (id: string, status: string, errorCode: string | null, hoursAgo: number) => db.sql`
      insert into inference_requests (request_id, requested_model, resolved_model, provider_id, streaming, status, http_status, error_code,
                                      usage_source, latency_ms, cost_status, started_at, created_at, request_had_tools)
      values (${id}, 'm', 'w-model', 'p', false, ${status}, ${status === "success" ? 200 : 503}, ${errorCode}, 'unavailable', 1000,
              'usage_unavailable', now(), now() - make_interval(hours => ${hoursAgo}), true)`;
    for (let i = 0; i < 5; i++) await row(`old-fail-${i}`, "error", "provider_unavailable", 10);
    for (let i = 0; i < 5; i++) await row(`ok-${i}`, "success", null, 0);
    for (let i = 0; i < 2; i++) await row(`old-ok-${i}`, "success", null, 10);

    const recent = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 168, recentWindowHours: 6, refreshMs: 60_000 });
    await recent.refresh();
    expect(recent.snapshot().models.get("w-model")).toMatchObject({ sampleCount: 5, successRate: 1 });
    expect(recent.snapshot()).toMatchObject({ windowHours: 168, recentWindowHours: 6 });
    // The 10-hour-old successes still count for the long-window cut-off rate.
    expect(recent.snapshot().models.get("w-model")!.truncation).toMatchObject({ sampleCount: 7 });

    const wide = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 168, recentWindowHours: 24, refreshMs: 60_000 });
    await wide.refresh();
    expect(wide.snapshot().models.get("w-model")).toMatchObject({ sampleCount: 12, successRate: 7 / 12 });

    // The timer recomputes the recent part every time, the long part only when it is due.
    await row("ok-late", "success", null, 0);
    await (recent as unknown as { tick(): Promise<void> }).tick();
    expect(recent.snapshot().models.get("w-model")!.sampleCount).toBe(6);
    expect(recent.snapshot().models.get("w-model")!.truncation).toMatchObject({ sampleCount: 7 });
    await recent.stop();
    await wide.stop();
  });

  it("keeps the long window's reliability for a model with too few recent calls, and counts fallback steps without an errorCode (D-25)", async () => {
    await db.sql`truncate table inference_requests, routing_decisions`;
    for (let i = 0; i < 20; i++) {
      await db.sql`
        insert into inference_requests (request_id, requested_model, resolved_model, provider_id, streaming, status, http_status, error_code,
                                        usage_source, latency_ms, cost_status, started_at, created_at)
        values (${`lt-${i}`}, 'm', 'rare-model', 'p', false, 'error', 503, 'provider_unavailable', 'unavailable', 1000,
                'usage_unavailable', now(), now() - make_interval(hours => ${i < 2 ? 0 : 30}))`;
    }
    // A fallback step written without an errorCode still counts as a failed attempt.
    await db.sql`
      insert into routing_decisions (decision_id, request_id, mode, strategy, inference_status, fallback_occurred, fallback_chain)
      values ('fb-noerr', 'r-fb-noerr', 'intelligent', 'balanced', 'success', true, ${JSON.stringify([{ fromModel: "stepless-model", toModel: "x" }])}::jsonb)`;
    const stats = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 168, recentWindowHours: 6, refreshMs: 60_000, minSamples: 5 });
    await stats.refresh();
    expect(stats.snapshot().models.get("rare-model")).toMatchObject({ sampleCount: 20, successRate: 0 });
    expect(stats.snapshot().models.get("stepless-model")).toMatchObject({ sampleCount: 1, successRate: 0 });
    await stats.stop();
  });

  it("uses the served attempt's own timing, and timed-out fallback attempts are latency samples of their model (R-47)", async () => {
    await db.sql`truncate table inference_requests, routing_decisions`;
    // Five requests served by laguna after minimax timed out at 120 s: the client waited ~122 s,
    // laguna itself took 1.7 s (0.5 s to first token).
    for (let i = 0; i < 5; i++) {
      await db.sql`
        insert into inference_requests (request_id, requested_model, resolved_model, provider_id, streaming, status, http_status,
                                        usage_source, input_tokens, output_tokens, latency_ms, ttft_ms, generation_ms, attempt_ttft_ms,
                                        cost_status, started_at)
        values (${`r47-${i}`}, 'auto', 'laguna', 'nim', true, 'success', 200, 'provider', ${1_000 + i * 1_000}, 300, 121700, 120500, 1700, 500,
                'unknown', now())`;
      await db.sql`
        insert into routing_decisions (decision_id, request_id, mode, strategy, inference_status, fallback_occurred, fallback_chain)
        values (${`rd-r47-${i}`}, ${`r47-${i}`}, 'intelligent', 'balanced', 'success', true,
                ${JSON.stringify([{ fromModel: "minimax", toModel: "laguna", errorCode: "provider_timeout", errorKind: "timeout", latencyMs: 120_000 }])}::jsonb)`;
    }
    const stats = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 1, refreshMs: 60_000 });
    await stats.refresh();
    const laguna = stats.snapshot().models.get("laguna")!;
    expect(laguna).toMatchObject({ sampleCount: 5, successRate: 1, latencyP50Ms: 1700, ttftP50Ms: 500 });
    expect(laguna.outputTokensPerSec).toBeCloseTo(250, 3); // 300 tokens in the 1.2 s after its own first token
    const minimax = stats.snapshot().models.get("minimax")!;
    expect(minimax).toMatchObject({ sampleCount: 5, successRate: 0, latencyP50Ms: 120_000 });
    await stats.stop();
  });

  it("counts tool calls written as text with cut-offs, served or discarded, and not as provider failures (R-54)", async () => {
    await db.sql`truncate table inference_requests, routing_decisions`;
    for (let i = 0; i < 4; i++) {
      await db.sql`
        insert into inference_requests (request_id, requested_model, resolved_model, provider_id, streaming, status, http_status,
                                        usage_source, latency_ms, cost_status, started_at, request_had_tools, tool_call_as_text, finish_reason)
        values (${`ttc-${i}`}, 'auto', 'laguna', 'nim', false, 'success', 200, 'unavailable', 1000, 'usage_unavailable', now(), true, ${i === 0}, 'stop')`;
    }
    await db.sql`
      insert into routing_decisions (decision_id, request_id, mode, strategy, inference_status, fallback_occurred, fallback_chain, task_category)
      values ('rd-ttc', 'ttc-1', 'intelligent', 'balanced', 'success', true,
              ${JSON.stringify([{ fromModel: "laguna", toModel: "minimax", errorCode: "tool_call_as_text", errorKind: "tool_call_as_text" }])}::jsonb, 'code_generation')`;
    const stats = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 1, refreshMs: 60_000 });
    await stats.refresh();
    const laguna = stats.snapshot().models.get("laguna")!;
    // 4 served agent turns + 1 discarded; 1 served and 1 discarded wrote the tool call as text.
    expect(laguna.truncation).toEqual({ sampleCount: 5, truncatedCount: 0, rate: 0, textToolCallCount: 2 });
    expect(laguna.successRate).toBe(1);
    await stats.stop();
  });

  it("computes cut-off rates from telemetry, including replies discarded by the truncation fallback (issue #2)", async () => {
    await db.sql`truncate table inference_requests, routing_decisions`;
    const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }];
    const agent = (model: string) => ({ model, messages: [{ role: "user", content: "Fix the failing test in src/a.mjs" }], tools });
    const cutOff = (_r: unknown, res: Parameters<typeof sendJson>[0]) => sendJson(res, 200, completion({ content: "", finish: "length" }));
    const ok = (_r: unknown, res: Parameters<typeof sendJson>[0]) => sendJson(res, 200, completion({ content: "done" }));

    // Explicit model (fixed mode): one cut-off agent turn, one normal agent turn, one cut-off side request.
    upstream.setHandlers(cutOff);
    await (await post(app, agent("nim-test"))).text();
    await (await post(app, { model: "nim-test", max_tokens: 3, messages: [{ role: "user", content: "title" }] })).text();
    upstream.setHandlers(ok);
    await (await post(app, agent("nim-test"))).text();
    // Automatic routing: the first choice is cut off and discarded, the next model serves.
    upstream.setHandlers(cutOff, ok);
    await (await post(app, agent("auto"))).text();
    await flush();

    const [rd] = await db.db.select().from(routingDecisions);
    const [step] = rd!.fallbackChain as Array<{ fromModel: string; toModel: string; errorCode: string }>;
    expect(step).toMatchObject({ errorCode: "length_truncation" });
    const rows = await db.sql<Array<{ had: boolean | null }>>`select request_had_tools as had from inference_requests order by started_at, id`; // inserts are async: id order is not request order
    expect(rows.map((r) => r.had)).toEqual([true, false, true, true]);

    const stats = new PostgresRoutingStats(db, pino({ level: "silent" }), { windowHours: 1, refreshMs: 60_000 });
    await stats.refresh();
    const snap = stats.snapshot();
    const nimFromFallback = step!.fromModel === "nim-test" ? 1 : 0;
    const nimServed = step!.toModel === "nim-test" ? 1 : 0;
    // nim-test: 2 explicit agent turns (1 cut off) + the discarded or served auto attempt. The side request never counts.
    expect(snap.models.get("nim-test")!.truncation).toEqual({
      sampleCount: 2 + nimFromFallback + nimServed,
      truncatedCount: 1 + nimFromFallback,
      rate: (1 + nimFromFallback) / (2 + nimFromFallback + nimServed),
    });
    // The discarded reply is not a provider failure.
    expect(snap.models.get("nim-test")!.successRate).toBe(1);
    expect(snap.models.get(step!.fromModel)!.truncation!.truncatedCount).toBeGreaterThanOrEqual(1);
    expect(snap.truncationByCategory.get(`${step!.fromModel}|${rd!.taskCategory}`)).toEqual({ sampleCount: 1, truncatedCount: 1, rate: 1 });
    expect(snap.truncationByCategory.get(`${step!.toModel}|${rd!.taskCategory}`)).toEqual({ sampleCount: 1, truncatedCount: 0, rate: 0 });

    // Rows written before request_had_tools existed (NULL) are not counted.
    await db.sql`update inference_requests set request_had_tools = null`;
    await stats.refresh();
    const after = stats.snapshot();
    expect(after.models.get(step!.toModel)?.truncation).toBeUndefined();
    expect(after.models.get(step!.fromModel)!.truncation).toEqual({ sampleCount: 1, truncatedCount: 1, rate: 1 });
    await stats.stop();
  });
});
