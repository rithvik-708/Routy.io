import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ModelConfigInput } from "../../../src/core/models/model.types.js";
import { completion, sendJson, startMockUpstream, type MockUpstream, type UpstreamHandler } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

const caps = { streaming: true, toolCalling: true, jsonMode: false };
// Two models behind each provider: NIM limits per model (default), OpenAI-compatible per key.
const MODELS: ModelConfigInput[] = [
  { id: "nim-big", providerId: "nvidia-nim", providerModelId: "nim/big", capabilities: caps },
  { id: "nim-small", providerId: "nvidia-nim", providerModelId: "nim/small", capabilities: caps },
  { id: "oai-big", providerId: "openai", providerModelId: "oai/big", capabilities: caps },
  { id: "oai-small", providerId: "openai", providerModelId: "oai/small", capabilities: caps },
];
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }];
const turn = (excluded: string[]) => ({
  model: "auto",
  messages: [{ role: "user", content: "Implement the parser in src/parse.ts" }],
  tools: TOOLS,
  routing: { strategy: "quality_first", excluded_models: excluded },
});

/** 429 for the first ranked model, a reply for anything else. */
const limitBig: UpstreamHandler = (r, res) =>
  String(r.body.model).endsWith("/big") ? sendJson(res, 429, { error: { message: "too many requests" } }, { "retry-after": "1" }) : sendJson(res, 200, completion({ content: "ok" }));

describe("429 scope through the gateway (R-43)", () => {
  let upstream: MockUpstream;
  let app: TestApp;

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({
      upstreamUrl: upstream.url,
      models: MODELS,
      routing: {
        models: {
          "nim-big": { tier: "large" },
          "nim-small": { tier: "small" },
          "oai-big": { tier: "large" },
          "oai-small": { tier: "small" },
        },
      },
    });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });
  beforeEach(async () => {
    await routingSettled(app, 0);
    app.routingMemory!.records.length = 0;
    upstream.requests.length = 0;
  });

  it("a per-model NIM 429 falls back to a sibling NIM model before responding", async () => {
    upstream.setHandlers(limitBig);
    const res = await post(app, turn(["oai-big", "oai-small"]));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routy-model")).toBe("nim-small");
    expect(upstream.requests.map((r) => r.body.model)).toEqual(["nim/big", "nim/small"]);
    await routingSettled(app);
    expect(app.routingMemory!.records[0]!.fallbackChain).toMatchObject([{ fromModel: "nim-big", toModel: "nim-small", errorKind: "rate_limit" }]);
  });

  it("a key-wide 429 does not fall back to a sibling model of the same provider", async () => {
    upstream.setHandlers(limitBig);
    const res = await post(app, turn(["nim-big", "nim-small"]));
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("provider_rate_limited");
    expect(upstream.requests.map((r) => r.body.model)).toEqual(["oai/big"]);
  });
});
