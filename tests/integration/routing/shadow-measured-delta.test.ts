import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { measuredShadowDelta } from "../../../src/core/routing/pricing/shadow-delta.js";
import type { ModelConfigInput } from "../../../src/core/models/model.types.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_MODELS, type TestApp } from "../../helpers/test-app.js";

const price = (inp: number, out: number, read?: number) => ({
  inputPerMillionTokens: inp,
  outputPerMillionTokens: out,
  ...(read !== undefined ? { cacheReadPerMillionTokens: read } : {}),
  currency: "USD" as const,
  version: "t",
  source: "test",
});

describe("measuredShadowDelta (#138)", () => {
  it("prices the same provider-reported usage at both models, cache included", () => {
    const usage = { inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100, cachedInputTokens: 600, source: "provider" as const };
    // Shadow (1/2, no cache price): 1000 × 1 + 100 × 2 = 1200; executed (4/8, read 1): 400 × 4 + 600 × 1 + 100 × 8 = 3000.
    expect(measuredShadowDelta(usage, price(1, 2), price(4, 8, 1))).toBeCloseTo((1_200 - 3_000) / 1e6, 12);
  });

  it("is null without provider usage or without a price", () => {
    const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11, source: "provider" as const };
    expect(measuredShadowDelta({ ...usage, source: "unavailable", inputTokens: null, outputTokens: null }, price(1, 1), price(1, 1))).toBeNull();
    expect(measuredShadowDelta(usage, null, price(1, 1))).toBeNull();
    expect(measuredShadowDelta(usage, price(1, 1), null)).toBeNull();
  });
});

describe("shadow rows use measured usage (#138)", () => {
  let up: MockUpstream;
  let app: TestApp;
  const models: ModelConfigInput[] = TEST_MODELS.map((m) => (m.id === "oai-test" ? { ...m, pricing: price(4, 8, 1) } : m));

  beforeAll(async () => {
    up = await startMockUpstream();
    up.setHandlers((_r, res) => {
      const body = completion({ content: "ok", usage: { prompt_tokens: 1_000, completion_tokens: 100 } }) as Record<string, any>;
      body["usage"]["prompt_tokens_details"] = { cached_tokens: 600 };
      sendJson(res, 200, body);
    });
    app = await startTestApp({
      upstreamUrl: up.url,
      models,
      routing: { safeDefaultModel: "nim-test", models: { "nim-test": { tier: "small" }, "oai-test": { tier: "large" } } },
    });
  });
  afterAll(async () => {
    await app?.close();
    await up?.close();
  });

  it("the delta is exact and marked measured for a priced pair", async () => {
    const res = await post(app, { model: "oai-test", messages: [{ role: "user", content: "hi there" }], routing: { mode: "shadow" } });
    expect(res.status).toBe(200);
    await routingSettled(app);
    const rd = app.routingMemory!.records[0]!;
    expect(rd).toMatchObject({ mode: "shadow", executedModel: "oai-test", selectedModel: "nim-test", shadowCostDeltaSource: "measured" });
    expect(rd.shadowCostDeltaUsd).toBeCloseTo((1_200 - 3_000) / 1e6, 12);
  });
});
