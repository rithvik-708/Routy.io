import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_TOOLS_V2, runAgent } from "../../../benchmarks/lib/agent.js";
import type { ChatResult, RoutyClient } from "../../../benchmarks/lib/client.js";
import { renderSessionReport, sessionSummary } from "../../../benchmarks/lib/report-v2.js";
import { fmtEstimated, fmtEstimates, renderReport, summarize, tokenEstimateSummary, type ReportMeta, type RunRecord } from "../../../benchmarks/lib/report.js";
import { createWorkspace } from "../../../benchmarks/lib/sandbox.js";
import { loadTasks } from "../../../benchmarks/lib/tasks.js";
import {
  estimateMissingUsage,
  estimateReceivedTokens,
  estimateRequestTokens,
  reachedProvider,
  sumEstimates,
  TOKEN_ESTIMATE_METHOD,
} from "../../../benchmarks/lib/token-estimate.js";

// Issue #11 (H-11): failed requests report no usage, so token counts are lower bounds. Reports flag
// them, and estimates are added separately: never mixed into provider-reported counts.

const res = (over: Partial<ChatResult>): ChatResult => ({
  ok: true, httpStatus: 200, content: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: null, ttftMs: 1, latencyMs: 1, retries: 0,
  requestId: null, executedModel: "m", provider: "p", routingMode: "fixed", decisionId: null, sessionAction: null, sessionId: null, ...over,
});

describe("token estimates (chars / 4, + 4 per message)", () => {
  it("estimates a request from everything sent: text, parts, tool calls, tool results and tool schemas", () => {
    const messages = [
      { role: "system", content: "x".repeat(40) },
      { role: "user", content: [{ type: "text", text: "y".repeat(20) }, { type: "image_url", image_url: { url: "data:..." } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
      { role: "tool", tool_call_id: "c", content: "z".repeat(8) },
    ];
    // 40 + 20 + ("read_file" 9 + '{"path":"a"}' 12) + 8 = 89 chars -> 23 tokens, + 4 x 4 messages
    expect(estimateRequestTokens(messages)).toBe(23 + 16);
    const tools = [{ type: "function", function: { name: "t" } }];
    expect(estimateRequestTokens(messages, tools)).toBe(Math.ceil((89 + JSON.stringify(tools).length) / 4) + 16);
    expect(estimateRequestTokens([])).toBe(0);
  });

  it("estimates the output received: content, reasoning and tool calls", () => {
    expect(estimateReceivedTokens({ content: "abcd", reasoning: "efgh", toolCalls: [{ id: "c", type: "function", function: { name: "ab", arguments: "cd" } }] })).toBe(3);
    expect(estimateReceivedTokens({ content: "", reasoning: "", toolCalls: [] })).toBe(0);
  });

  it("only estimates what the provider did not report", () => {
    const msgs = [{ role: "user", content: "x".repeat(400) }];
    expect(estimateMissingUsage(res({ usage: { prompt_tokens: 10, completion_tokens: 5 } }), msgs)).toBeNull();
    expect(estimateMissingUsage(res({ usage: null, content: "y".repeat(40) }), msgs)).toEqual({ input: 104, output: 10 });
    expect(estimateMissingUsage(res({ usage: { prompt_tokens: 10 }, content: "y".repeat(40) }), msgs)).toEqual({ input: null, output: 10 });
  });

  it("estimates no input for a request that never reached a provider", () => {
    const msgs = [{ role: "user", content: "x".repeat(400) }];
    const failed = (over: Partial<ChatResult>) => res({ ok: false, ttftMs: null, finishReason: null, ...over });
    // Refused before any provider read the prompt: connection failure, 4xx, other gateway errors.
    for (const r of [
      failed({ httpStatus: 0, errorCode: "network" }),
      failed({ httpStatus: 429, errorCode: "rate_limited" }),
      failed({ httpStatus: 400, errorCode: "invalid_request" }),
      failed({ httpStatus: 503, errorCode: "provider_unavailable" }),
    ]) {
      expect(reachedProvider(r)).toBe(false);
      expect(estimateMissingUsage(r, msgs)).toEqual({ input: 0, output: 0 });
    }
    // A provider was working on it: timeouts, or the stream had started.
    for (const r of [
      failed({ httpStatus: 504, errorCode: "provider_timeout" }),
      failed({ httpStatus: 0, errorCode: "client_timeout" }),
      failed({ httpStatus: 200, errorCode: "provider_timeout", ttftMs: 5, content: "partial" }),
    ]) {
      expect(reachedProvider(r)).toBe(true);
      expect(estimateMissingUsage(r, msgs)!.input).toBe(104);
    }
  });

  it("sums per-request estimates, and has nothing to sum when every request reported usage", () => {
    expect(sumEstimates([null, undefined])).toBeUndefined();
    expect(sumEstimates([{ input: 100, output: 5 }, null, { input: null, output: 7 }])).toEqual({ input: 100, output: 12, turns: 2, method: TOKEN_ESTIMATE_METHOD });
  });
});

describe("agent loop", () => {
  const task = loadTasks("v2").find((t) => t.id === "h08-config-env-docs")!;
  const listCall = { id: "c1", type: "function" as const, function: { name: "list_files", arguments: "{}" } };

  it("estimates only the turns without provider usage, from the request as sent, and leaves provider counts untouched", async () => {
    const sentSizes: number[] = [];
    const replies = [
      res({ toolCalls: [listCall], finishReason: "tool_calls", usage: { prompt_tokens: 900, completion_tokens: 30 } }),
      res({ ok: false, httpStatus: 504, errorCode: "provider_timeout", content: "partial answer", reasoning: "thinking" }),
    ];
    const client = {
      chat: async (b: { messages: Array<Record<string, unknown>>; tools: unknown[] }) => {
        sentSizes.push(estimateRequestTokens(b.messages, b.tools));
        return replies.shift()!;
      },
    } as unknown as RoutyClient;
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      const out = await runAgent(client, task, ws.dir, { model: "m" }, { tools: AGENT_TOOLS_V2 });
      expect(out.endedBy).toBe("error");
      expect(out.turns[0]).toMatchObject({ promptTokens: 900, completionTokens: 30 });
      expect(out.turns[0]!.estimatedTokens).toBeUndefined();
      expect(out.turns[1]).toMatchObject({ promptTokens: null, completionTokens: null });
      // The second request's estimate is of what was sent on turn 2 (the grown conversation), not later.
      expect(out.turns[1]!.estimatedTokens).toEqual({ input: sentSizes[1], output: estimateReceivedTokens({ content: "partial answer", reasoning: "thinking", toolCalls: [] }) });
      expect(sentSizes[1]).toBeGreaterThan(sentSizes[0]!);
    } finally {
      ws.dispose();
    }
  });
});

describe("reports", () => {
  const rec = (strategy: string, taskId: string, extra: Partial<RunRecord> = {}): RunRecord => ({
    strategy, taskId, split: "dev", category: "code_generation", routedCategory: null, routedComplexity: null, run: 1, status: "passed", detail: "",
    modelPerTurn: ["m"], decisionIds: [], requestIds: [], turns: 2, toolCalls: 1, retries: 0, ttftMs: 1, latencyMs: 1,
    inputTokens: 1000, outputTokens: 100, reasoningTokens: null, costUsd: null, costKnown: false, finishReason: "stop", startedAt: "",
    tokenCoverage: { turnsWithUsage: 2, turns: 2 }, ...extra,
  });
  const est = (input: number, output: number, turns = 1) => ({ input, output, turns, method: TOKEN_ESTIMATE_METHOD });
  const records = [
    rec("A", "t1"),
    // Turn 2 of 2 failed: provider counts cover turn 1 only; the estimate covers turn 2.
    rec("A", "t2", { status: "error", inputTokens: 500, outputTokens: 50, tokenCoverage: { turnsWithUsage: 1, turns: 2 }, estimatedTokens: est(700, 20) }),
    // Failed on turn 1: no provider counts at all.
    rec("A", "t3", { status: "error", turns: 1, inputTokens: null, outputTokens: null, tokenCoverage: { turnsWithUsage: 0, turns: 1 }, estimatedTokens: est(300, 0) }),
  ];

  it("summarises provider totals and estimates separately", () => {
    expect(tokenEstimateSummary(records)).toEqual({
      runsMissingUsage: 2,
      turnsMissingUsage: 2,
      estimatedInput: 1000,
      estimatedOutput: 20,
      totalInput: 1000 + 500 + 700 + 300,
      totalOutput: 100 + 50 + 20,
      runsWithoutEstimate: 0,
    });
    expect(tokenEstimateSummary([rec("A", "t1")]).runsMissingUsage).toBe(0);
  });

  it("formats totals as plain, estimated (~), or lower bounds (≥) when records predate estimates", () => {
    const s = tokenEstimateSummary(records);
    expect(fmtEstimated(s.totalInput, s)).toBe("~2500");
    expect(fmtEstimates(s)).toBe("~1000 / ~20");
    const old = tokenEstimateSummary([rec("A", "t9", { inputTokens: 400, tokenCoverage: { turnsWithUsage: 1, turns: 2 } })]);
    expect(fmtEstimated(old.totalInput, old)).toBe("≥400");
    expect(fmtEstimates(old)).toBe("not estimated (records predate estimates)");
    const mixed = tokenEstimateSummary([...records, rec("A", "t9", { inputTokens: 400, tokenCoverage: { turnsWithUsage: 1, turns: 2 } })]);
    expect(fmtEstimated(mixed.totalInput, mixed)).toBe("≥~2900");
    expect(fmtEstimates(mixed)).toBe("~1000 / ~20 (2 of 3 runs)");
    expect(fmtEstimated(1234, { runsMissingUsage: 0, runsWithoutEstimate: 0 })).toBe("1234");
  });

  it("v2: a Token counts table beside the provider figures, only when something is missing", () => {
    const md = renderSessionReport(records, ["A"], []);
    expect(md).toContain("### Token counts");
    expect(md).toContain("| `A` | ≥1500 | ≥150 | 2 of 3 sessions, 2 request(s) | ~1000 / ~20 | ~2500 / ~170 |");
    expect(md).toContain("not provider counts");
    expect(sessionSummary("A", records).inputTokens).toBe(1500); // provider totals never include estimates
    expect(renderSessionReport([rec("A", "t1")], ["A"], [])).not.toContain("### Token counts");
  });

  it("v1: averages say how many runs are complete, and estimates are listed per strategy", () => {
    const meta = {
      datasetVersion: "v1", split: "dev", runs: 1, startedAt: "a", finishedAt: "b", gitSha: "s", gitDirty: false, configHashes: {},
      qualityScores: { present: false, datasetVersion: null, gitSha: null, sources: {} }, servableModels: [], strategies: ["A"], skipped: [],
      temperature: 0, baseUrl: "http://x", node: "v24", notes: [],
    } satisfies ReportMeta;
    const s = summarize("A", records, new Set());
    expect(s.runsWithCompleteTokens).toBe(1);
    expect(s.avgInputTokens).toBe(750); // provider counts only: (1000 + 500) / 2 runs with a count
    const md = renderReport(meta, records, [s], null);
    expect(md).toContain("| 750 (1/3 runs complete) | 75 (1/3 runs complete) |");
    expect(md).toContain("- `A`: 2 run(s), 2 request(s) without usage; estimates for them (input / output): ~1000 / ~20; total incl. estimates ~2500 input / ~170 output.");
    const clean = renderReport(meta, [rec("A", "t1")], [summarize("A", [rec("A", "t1")], new Set())], null);
    expect(clean).not.toContain("runs complete");
    expect(clean).not.toContain("estimates for them");
  });
});
