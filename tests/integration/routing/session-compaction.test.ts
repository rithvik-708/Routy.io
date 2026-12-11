import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { QualityScoresFile } from "../../../src/core/routing/quality/quality-store.js";
import { InMemorySessionStore } from "../../../src/core/sessions/session-store.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../../helpers/mock-upstream.js";
import { post, routingSettled, startTestApp, TEST_KEY, type TestApp } from "../../helpers/test-app.js";

// R-52: after OpenCode compacted the context, the session was reclassified as a different task:
// category, complexity and the quality source were recomputed from the summary prompt.

const ROUTING = {
  safeDefaultModel: "nim-test",
  models: { "nim-test": { tier: "small", fallbackLatencyMs: 1_000 }, "oai-test": { tier: "large", fallbackLatencyMs: 9_000 } },
};
// Measured quality for code_generation only, as in the field test: tool_orchestration falls
// back to the overall rate (a different quality source).
const QUALITY: QualityScoresFile = {
  version: "t",
  generatedAt: "2026-12-11",
  source: "benchmark_dev",
  datasetVersion: "v-test",
  split: "dev",
  models: {
    "nim-test": { overall: { passed: 7, total: 10 }, categories: { code_generation: { passed: 8, total: 10 } } },
    "oai-test": { overall: { passed: 9, total: 10 }, categories: { code_generation: { passed: 9, total: 10 } } },
  },
};
const TOOLS = ["read", "write", "edit", "bash"].map((name) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } }));
const TASK = "Implement a concurrent job scheduler with retries and exponential backoff in src/scheduler.js, so that the hidden tests pass.";
const read = (id: string, path: string, content: string) => [
  { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: path }) } }] },
  { role: "tool", tool_call_id: id, content },
];

describe("a session keeps its task across a context compaction (R-52)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  const store = new InMemorySessionStore();
  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: ROUTING, sessionStore: store, qualityScores: QUALITY });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });

  it("keeps the category, the peak complexity and the quality source after the compaction", async () => {
    const send = async (body: object, promptTokens: number) => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "ok", usage: { prompt_tokens: promptTokens, completion_tokens: 50 } })));
      const res = await post(app, { model: "auto", ...body }, TEST_KEY, undefined, { "x-opencode-session-id": "ses_compact" });
      expect(res.status).toBe(200);
    };
    const history = [{ role: "user", content: TASK }, ...read("c1", "/w/src/scheduler.js", "export function runJobs() {}")];
    // Before: agent turns on the task, the context growing to 111k tokens.
    await send({ messages: [{ role: "user", content: TASK }], tools: TOOLS }, 20_000);
    await send({ messages: history, tools: TOOLS }, 111_622);
    // OpenCode's compaction call: the whole context, summarised.
    await send({ messages: [...history, { role: "user", content: "Summarize the conversation so far in a few key points for a continuation." }] }, 111_622);
    // After: the summary replaces the history; the agent loop goes on.
    const summary = "Summary of the work so far: the scheduler file exists and needs its runJobs export filled in. Use the tools to proceed.";
    await send({ messages: [{ role: "user", content: summary }, ...read("c2", "/w/package.json", '{"type":"module"}')], tools: TOOLS }, 28_800);
    await send({ messages: [{ role: "user", content: summary }, ...read("c2", "/w/package.json", '{"type":"module"}'), ...read("c3", "/w/src/scheduler.js", "export function runJobs() {}")], tools: TOOLS }, 29_500);
    await routingSettled(app, 5);

    const rows = app.routingMemory!.records;
    const [first, before, compaction, after, later] = rows;
    expect(first!.taskCategory).toBe("code_generation");
    expect(compaction!.taskCategory).toBe("summarization");
    // The compaction call itself is estimated for the session's category: no quality-source change.
    expect(compaction!.qualitySource).toBe(before!.qualitySource);
    expect(compaction!.sessionAction).not.toBe("switch");
    // After the compaction: same category, complexity and quality source as before it.
    for (const r of [after!, later!]) {
      expect(r.taskCategory).toBe("code_generation");
      expect(r.complexity).toBe(before!.complexity);
      expect(r.complexityScore).toBe(before!.complexityScore);
      expect(r.qualitySource).toBe("benchmark_dev_category");
    }
    expect(after!.reasons.join(" ")).toContain("context compaction detected");
    expect(later!.reasons.join(" ")).not.toContain("context compaction detected");
    expect(store.rows.get("ses_compact")!.affinity).toMatchObject({ taskCategory: "code_generation", compactedAt: 4 });
  });
});
