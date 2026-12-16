import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { QualityCheckRecord } from "../../../src/core/routing/quality/quality-checker.js";
import { chunk, completion, sendJson, sendSse, startMockUpstream, usageChunk, type MockUpstream } from "../../helpers/mock-upstream.js";
import { routingSettled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

// #139 acceptance: with a judge failing model X on category Y, routing stops choosing X for Y
// after k checks (and only for Y), and an endpoint shows pass rate per model x category.

const PROMPT_Y = "Translate this sentence into French: the cat sleeps on the warm windowsill.";
const PROMPT_OTHER = "Write a Python function that returns the n-th Fibonacci number using iteration.";
const K = 3;

describe("live quality checks (#139)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  const records: QualityCheckRecord[] = [];
  const judged: string[] = [];

  beforeAll(async () => {
    upstream = await startMockUpstream();
    // Each model answers with its own name, so the judge can tell them apart.
    upstream.setHandlers((r, res) =>
      r.body.stream
        ? sendSse(res, [chunk({ role: "assistant", content: "answer " }), chunk({ content: `from ${r.body.model}` }), chunk({}, "stop"), usageChunk(5, 3), "[DONE]"])
        : sendJson(res, 200, completion({ content: `answer from ${r.body.model}` })),
    );
    app = await startTestApp({
      upstreamUrl: upstream.url,
      routing: {
        safeDefaultModel: "nim-test",
        defaultStrategy: "quality_first",
        models: { "nim-test": { tier: "small" }, "oai-test": { tier: "large" } },
        quality: { live: { enabled: true, baselineModel: "nim-test", judgeModel: "nim-test", minSamples: K, sampleRate: 0.05 } },
      },
      qualityDraw: () => 0, // every eligible request is sampled
      qualityBaseline: { answer: async () => "reference answer" },
      qualityJudge: {
        score: async ({ requestText, candidate }) => {
          judged.push(candidate);
          // Model X (oai-test, upstream gpt-test) fails category Y; everything else passes.
          return requestText.includes("French") && candidate.includes("gpt-test") ? { score: 1, reason: "wrong" } : { score: 5, reason: "fine" };
        },
      },
      qualityCheckSink: { record: (r) => void records.push(r) },
    });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });

  const ask = async (prompt: string, stream = false) => {
    const res = await fetch(`${app.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TEST_KEY}` },
      body: JSON.stringify({ model: "auto", stream, messages: [{ role: "user", content: prompt }] }),
    });
    expect(res.status).toBe(200);
    await res.text();
    await app.qualityChecker!.flush();
    const before = app.routingMemory!.records.length;
    await routingSettled(app, before + 1);
    const rec = app.routingMemory!.records.at(-1)!;
    return { model: rec.executedModel ?? rec.selectedModel, category: rec.taskCategory };
  };

  it("routing stops choosing the failing model for that category after k checks, and only for it", async () => {
    const first = await ask(PROMPT_Y);
    expect(first.model).toBe("oai-test");
    const other = await ask(PROMPT_OTHER);
    expect(other.model).toBe("oai-test");
    expect(other.category).not.toBe(first.category);

    for (let i = 1; i < K; i++) expect((await ask(PROMPT_Y, i % 2 === 0)).model).toBe("oai-test");
    // K failed checks for (oai-test, Y): its live score (0 + 2 x 0.75) / (3 + 2) = 0.3 is below nim-test's 0.55.
    expect(app.quality.liveFor("oai-test", first.category!)).toEqual({ passed: 0, total: K });
    expect((await ask(PROMPT_Y)).model).toBe("nim-test");
    // Another category keeps its own evidence.
    expect((await ask(PROMPT_OTHER)).model).toBe("oai-test");

    // The stored rows carry scores and ids only.
    expect(records.filter((r) => r.modelId === "oai-test" && !r.passed)).toHaveLength(K);
    expect(Object.keys(records[0]!).sort()).toEqual(["baselineModelId", "category", "createdAt", "decisionId", "judgeModelId", "modelId", "passed", "requestId", "rubricVersion", "score"]);
    // The baseline's own answers are never checked against itself.
    expect(judged.every((c) => !c.includes("meta/test-model"))).toBe(true);
  });

  it("GET /v1/routing/quality shows the pass rate per model x category", async () => {
    const res = await fetch(`${app.baseUrl}/v1/routing/quality`, { headers: { authorization: `Bearer ${TEST_KEY}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { live_enabled: boolean; data: Array<{ model: string; category: string; pass_rate: number; checks: number; used_by_routing: boolean }> };
    expect(body.live_enabled).toBe(true);
    const failing = body.data.filter((d) => d.model === "oai-test" && d.pass_rate === 0);
    expect(failing).toHaveLength(1);
    expect(failing[0]).toMatchObject({ checks: K, used_by_routing: true });
    expect(body.data.some((d) => d.model === "oai-test" && d.pass_rate === 1)).toBe(true);
  });
});

describe("live quality checks are off by default (#139)", () => {
  it("no checker, no sampling", async () => {
    const app = await startTestApp({ upstreamUrl: "http://127.0.0.1:9" });
    expect(app.qualityChecker).toBeNull();
    await app.close();
  });

  it("refuses to start when enabled without a baseline or judge model", async () => {
    await expect(startTestApp({ upstreamUrl: "http://127.0.0.1:9", routing: { quality: { live: { enabled: true } } } })).rejects.toThrow(/baselineModel and judgeModel/);
    await expect(
      startTestApp({ upstreamUrl: "http://127.0.0.1:9", routing: { quality: { live: { enabled: true, baselineModel: "nope", judgeModel: "nim-test" } } } }),
    ).rejects.toThrow(/baselineModel 'nope' is not a configured model/);
  });
});
