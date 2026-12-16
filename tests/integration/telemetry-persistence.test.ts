import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../../src/database/client.js";
import { inferenceRequests } from "../../src/database/schema.js";
import { PostgresTelemetrySink } from "../../src/observability/telemetry.service.js";
import { TelemetryRetention } from "../../src/observability/telemetry-retention.js";
import { pino } from "pino";
import { completion, sendJson, sendSse, startMockUpstream, toolCallStream, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, startTestApp, type TestApp } from "../helpers/test-app.js";

const url = process.env["TEST_DATABASE_URL"];

describe.skipIf(!url)("telemetry persistence (PostgreSQL)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  let db: DatabaseHandle;

  beforeAll(async () => {
    db = createDatabase(url!);
    await db.sql`truncate table inference_requests`;
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, sink: new PostgresTelemetrySink(db) });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
    await db?.close();
  });

  const rowFor = async (requestId: string) => {
    await app.telemetry.flush();
    const rows = await db.db.select().from(inferenceRequests).where(eq(inferenceRequests.requestId, requestId));
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it("persists a successful non-streaming request with usage and cost", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ usage: { prompt_tokens: 1000, completion_tokens: 500 } })));
    const res = await post(app, { model: "nim-test", messages: [{ role: "user", content: "secret prompt text" }] });
    expect(res.status).toBe(200);
    const row = await rowFor(res.headers.get("x-request-id")!);
    expect(row).toMatchObject({
      requestedModel: "nim-test",
      resolvedModel: "nim-test",
      providerId: "nvidia-nim",
      providerModelId: "meta/test-model",
      streaming: false,
      status: "success",
      httpStatus: 200,
      upstreamStatus: 200,
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      usageSource: "provider",
      costStatus: "estimated",
      pricingVersion: "test-v1",
      retries: 0,
      clientDisconnected: false,
    });
    expect(row.estimatedCostUsd).toBeCloseTo(0.001 + 0.001, 10);
    expect(row.pricingSnapshot).toMatchObject({ inputPerMillionTokens: 1, outputPerMillionTokens: 2, version: "test-v1" });
    // Prompts are never stored.
    expect(JSON.stringify(row)).not.toContain("secret prompt text");
  });

  it("persists streaming requests with time-to-first-token and tool-call count", async () => {
    upstream.setHandlers((_r, res) => sendSse(res, toolCallStream()));
    const res = await post(app, {
      model: "nim-test",
      stream: true,
      messages: [{ role: "user", content: "x" }],
      tools: [{ type: "function", function: { name: "read_file" } }],
    });
    await res.text();
    const row = await rowFor(res.headers.get("x-request-id")!);
    expect(row).toMatchObject({ streaming: true, status: "success", toolCallCount: 2, finishReason: "tool_calls", inputTokens: 30 });
    expect(row.timeToFirstTokenMs).not.toBeNull();
    expect(row.generationMs).not.toBeNull();
  });

  it("persists failures with error codes", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 429, {}));
    const res = await post(app, { model: "nim-test", messages: [{ role: "user", content: "x" }] });
    const row = await rowFor(res.headers.get("x-request-id")!);
    expect(row).toMatchObject({
      status: "error",
      httpStatus: 429,
      upstreamStatus: 429,
      errorCode: "provider_rate_limited",
      usageSource: "unavailable",
      inputTokens: null,
      estimatedCostUsd: null,
    });

    const unknown = await post(app, { model: "nope", messages: [{ role: "user", content: "x" }] });
    expect(await rowFor(unknown.headers.get("x-request-id")!)).toMatchObject({
      requestedModel: "nope",
      resolvedModel: null,
      errorCode: "model_not_found",
      costStatus: "pricing_unknown",
    });
  });

  it("prunes telemetry past the retention window in batches, and keeps recent rows (D-18)", async () => {
    await app.telemetry.flush();
    await db.sql`truncate table inference_requests, routing_decisions`;
    const insertOld = (n: number, daysAgo: number) => db.sql`
      insert into inference_requests (request_id, requested_model, streaming, status, http_status, usage_source, latency_ms, cost_status, started_at, created_at)
      select 'old-' || ${daysAgo} || '-' || g, 'm', false, 'success', 200, 'unavailable', 1, 'usage_unavailable', now(), now() - make_interval(days => ${daysAgo})
      from generate_series(1, ${n}) g`;
    await insertOld(7, 40);
    await insertOld(3, 1);
    await db.sql`
      insert into routing_decisions (decision_id, request_id, mode, strategy, inference_status, created_at)
      values ('rd-old', 'x', 'intelligent', 'balanced', 'success', now() - interval '40 days'),
             ('rd-new', 'y', 'intelligent', 'balanced', 'success', now())`;

    const retention = new TelemetryRetention(db, pino({ level: "silent" }), { retentionDays: 30, batchSize: 2 });
    expect(await retention.run()).toEqual({ inference_requests: 7, routing_decisions: 1, quality_checks: 0 });
    const [{ n }] = (await db.sql`select count(*)::int as n from inference_requests`) as unknown as [{ n: number }];
    expect(n).toBe(3);
    const rd = await db.sql`select decision_id from routing_decisions`;
    expect(rd.map((r) => r["decision_id"])).toEqual(["rd-new"]);

    const off = new TelemetryRetention(db, pino({ level: "silent" }), { retentionDays: 0 });
    expect(off.enabled).toBe(false);
  });
});
