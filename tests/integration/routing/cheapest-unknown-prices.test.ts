import { afterEach, describe, expect, it } from "vitest";
import type { ModelConfigInput } from "../../../src/core/models/model.types.js";
import type { RoutingConfigInput } from "../../../src/core/routing/routing.config.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_KEY, TEST_MODELS, type TestApp } from "../../helpers/test-app.js";

// Issue #6 (R-06): auto:cheapest turned into "always laguna" (the safe default) because no model
// had a price. It now ranks by verified prices, else by a declared relative cost, else refuses.

const UNPRICED: ModelConfigInput[] = TEST_MODELS.map((m) => ({ ...m, pricing: null }));
const ROUTING: RoutingConfigInput = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
const hi = [{ role: "user", content: "hi there" }];
const admin = { authorization: `Bearer ${TEST_KEY}`, "content-type": "application/json" };

describe("auto:cheapest with unknown prices (issue #6)", () => {
  let upstream: MockUpstream | undefined;
  let app: TestApp | undefined;
  const start = async (routing: RoutingConfigInput, models: ModelConfigInput[] = UNPRICED) => {
    upstream = await startMockUpstream();
    upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok" })));
    app = await startTestApp({ upstreamUrl: upstream.url, routing, models });
    return { upstream, app };
  };
  afterEach(async () => {
    await app?.close();
    await upstream?.close();
    app = undefined;
    upstream = undefined;
  });

  it("refuses with 400 strategy_unavailable instead of serving the safe default, and executes nothing", async () => {
    const { app, upstream } = await start(ROUTING);
    const res = await post(app, { model: "auto", messages: hi, routing: { strategy: "cheapest" } });
    expect(res.status).toBe(400);
    const err = ((await res.json()) as any).error;
    expect(err).toMatchObject({ type: "routing_error", code: "strategy_unavailable", param: "routing.strategy" });
    expect(err.message).toMatch(/Routing strategy 'cheapest' cannot rank the eligible models: none of the \d+ eligible model\(s\)/);
    expect(upstream.requests).toHaveLength(0);
    await routingSettled(app, 1);
    expect(app.routingMemory!.records[0]).toMatchObject({ inferenceStatus: "not_executed", routingError: "strategy_unavailable", httpStatus: 400, errorCode: "strategy_unavailable", selectedModel: null });
  });

  it("the dry-run explain endpoint reports the same refusal", async () => {
    const { app } = await start(ROUTING);
    const res = await fetch(`${app.baseUrl}/v1/routing/explain`, { method: "POST", headers: admin, body: JSON.stringify({ model: "x", messages: hi, routing: { strategy: "cheapest" } }) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("strategy_unavailable");
  });

  it("other strategies are unaffected by missing prices", async () => {
    const { app } = await start(ROUTING);
    expect((await post(app, { model: "auto", messages: hi, routing: { strategy: "balanced" } })).status).toBe(200);
    expect((await post(app, { model: "auto", messages: hi, routing: { strategy: "quality_first" } })).status).toBe(200);
  });

  it("ranks by the operator-declared relative cost when there are no prices", async () => {
    const { app } = await start({
      ...ROUTING,
      models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000, relativeCost: 5 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000, relativeCost: 1 } },
    });
    // The safe default (nim-test) is no longer chosen just for being the safe default.
    const res = await post(app, { model: "auto", messages: hi, routing: { strategy: "cheapest" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("oai-test");
    await routingSettled(app, 1);
    const rec = app.routingMemory!.records[0]!;
    expect(rec.strategy).toContain("cheapest:relative_cost");
    expect(rec.costKnown).toBe(false);
    expect(rec.estimatedCostUsd).toBeNull();
    expect(rec.candidates.find((c) => c.modelId === "oai-test")).toMatchObject({ relativeCost: 1 });
  });

  it("still ranks by verified prices when some model has one", async () => {
    const { app } = await start(ROUTING, TEST_MODELS); // nim-test is priced in the fixtures
    const res = await post(app, { model: "auto", messages: hi, routing: { strategy: "cheapest" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("nim-test");
  });

  it("refuses to start with cheapest as the default strategy when nothing could ever be ranked", async () => {
    upstream = await startMockUpstream();
    await expect(startTestApp({ upstreamUrl: upstream.url, routing: { ...ROUTING, defaultStrategy: "cheapest" }, models: UNPRICED })).rejects.toThrow(
      /defaultStrategy is 'cheapest' but no enabled model has verified pricing/,
    );
    const ok = await startTestApp({
      upstreamUrl: upstream.url,
      routing: { ...ROUTING, defaultStrategy: "cheapest", models: { ...ROUTING.models, "oai-test": { tier: "large", relativeCost: 2 } } },
      models: UNPRICED,
    });
    await ok.close();
  });
});
