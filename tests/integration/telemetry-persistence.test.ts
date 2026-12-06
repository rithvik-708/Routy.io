import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../../src/database/client.js";
import { inferenceRequests } from "../../src/database/schema.js";
import { PostgresTelemetrySink } from "../../src/observability/telemetry.service.js";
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
});
