import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_TOOLS, AGENT_TOOLS_V2, DEFAULT_TRUNCATION_POLICY, executeTool, findTestFiles, runAgent, searchFiles, TRUNCATION_CONTINUE_PROMPT } from "../../../benchmarks/lib/agent.js";
import type { ChatResult, RoutyClient } from "../../../benchmarks/lib/client.js";
import { evaluateAgentWorkspace } from "../../../benchmarks/lib/evaluate.js";
import { createWorkspace } from "../../../benchmarks/lib/sandbox.js";
import {
  cutOffSummary, DEFAULT_REQUEST_TIMEOUT_MS, mulberry32, paired, renderSessionReport, truncationPolicyConflict, SESSION_ID_PATTERN, sessionActionsOf, sessionIdFor, sessionSummary, signTestP, SLOW_REQUEST_MS, slowTurnsOf, wilson,
} from "../../../benchmarks/lib/report-v2.js";
import { fmtPartial, partialTotal, renderReport, summarize, type ReportMeta, type RunRecord } from "../../../benchmarks/lib/report.js";
import { agentMaxTurns, loadManifest, loadTasks, type BenchTask } from "../../../benchmarks/lib/tasks.js";
import { qualityScoresFileSchema } from "../../../src/core/routing/quality/quality-store.js";

const tasks = loadTasks("v2");

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).replace(/\\/g, "/"));
    }
  };
  walk(dir);
  return out;
}

/** Workspace with an optional overlay applied, evaluated with the task's evaluator. */
async function evalWith(task: BenchTask, overlays: string[]) {
  const ws = createWorkspace(join(task.dir, "workspace"));
  try {
    for (const o of overlays) cpSync(join(task.dir, o), ws.dir, { recursive: true });
    return await evaluateAgentWorkspace(task, ws.dir);
  } finally {
    ws.dispose();
  }
}

describe("benchmark dataset v2", () => {
  it("is a separate, versioned dataset of agent tasks with v2 metadata", () => {
    expect(loadManifest("v2").version).toBe("v2");
    expect(tasks.length).toBeGreaterThanOrEqual(4);
    expect(new Set(tasks.map((t) => t.id)).size).toBe(tasks.length);
    for (const t of tasks) {
      expect(t.kind, t.id).toBe("agent");
      expect(t.taskType, t.id).toBeDefined();
      expect(t.complexity, t.id).toBeDefined();
      expect(t.expectedTools?.length, t.id).toBeGreaterThan(0);
      expect(t.timeoutMs, t.id).toBeGreaterThan(0);
      expect(agentMaxTurns(t), t.id).toBeGreaterThanOrEqual(10);
    }
  });

  it("keeps v1 task ids disjoint from v2 (no leakage by reuse)", () => {
    const v1 = new Set(loadTasks("v1").map((t) => t.id));
    for (const t of tasks) expect(v1.has(t.id), t.id).toBe(false);
  });

  it("never ships hidden tests, mutants or references inside the agent workspace", () => {
    for (const t of tasks) {
      const ws = filesUnder(join(t.dir, "workspace"));
      for (const f of filesUnder(join(t.dir, "hidden"))) expect(ws, `${t.id}: ${f}`).not.toContain(f);
      expect(ws.some((f) => f.includes("hidden") || f.startsWith("mutants") || f.startsWith("reference")), t.id).toBe(false);
      const ev = t.evaluator;
      if (ev.type === "agent_tests") for (const h of ev.hiddenTests ?? []) expect(existsSync(join(t.dir, "hidden", h)), h).toBe(true);
    }
  });

  it("does not leak expected answers into prompts", () => {
    for (const t of tasks) {
      const ev = t.evaluator;
      if (ev.type !== "agent_file_json") continue;
      for (const v of Object.values(ev.expected)) {
        // The prompt must name the entry point as a premise; that is not the answer.
        const premises = new Set(["main.mjs"]);
        if (Array.isArray(v)) for (const x of v) if (!premises.has(String(x))) expect(t.renderedPrompt.includes(String(x)), `${t.id}: ${String(x)}`).toBe(false);
        expect(t.renderedPrompt.includes(JSON.stringify(v)), `${t.id}: whole answer`).toBe(false);
      }
    }
  });

  it("every mutant differs from the workspace source", () => {
    for (const t of tasks) {
      if (t.evaluator.type !== "agent_test_generation") continue;
      for (const m of t.evaluator.mutants) {
        const files = filesUnder(join(t.dir, "mutants", m));
        expect(files.length, `${t.id}/${m}`).toBeGreaterThan(0);
        for (const f of files) {
          expect(readFileSync(join(t.dir, "mutants", m, f), "utf8"), `${t.id}/${m}/${f}`).not.toBe(readFileSync(join(t.dir, "workspace", f), "utf8"));
        }
      }
    }
  });
});

describe("v2 evaluator self-test: pristine fails, reference passes (3x, flakiness check)", { timeout: 180_000 }, () => {
  for (const task of tasks) {
    it(task.id, async () => {
      const pristine = await evalWith(task, []);
      expect(pristine.status, pristine.detail).not.toBe("passed");
      const overlay = task.evaluator.type === "agent_test_generation" ? ["reference-tests"] : ["reference"];
      for (let i = 0; i < 3; i++) {
        const r = await evalWith(task, overlay);
        expect(r.status, `${r.detail}\n${r.testOutput ?? ""}`).toBe("passed");
      }
    });
  }

  it("hidden tests decide: passing only the visible tests is not enough", async () => {
    const task = tasks.find((t) => t.id === "d02-cart-discounts")!;
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      // Fix only the visible rule (no stacking) and nothing else.
      const p = join(ws.dir, "src/discounts.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace("for (const code of codes) {", "let pctDone = false;\n  for (const code of [...codes].sort((a, b) => (CODES[b]?.value ?? 0) - (CODES[a]?.value ?? 0))) {").replace('if (d.kind === "percent") total', 'if (d.kind === "percent" && !pctDone && (pctDone = true)) total').replace("else total -= d.cents", "else if (d.kind === \"fixed\") total -= d.cents"));
      const visibleOnly = await evaluateAgentWorkspace({ ...task, evaluator: { ...task.evaluator, hiddenTests: [] } as never }, ws.dir);
      expect(visibleOnly.status, visibleOnly.testOutput).toBe("passed");
      expect((await evaluateAgentWorkspace(task, ws.dir)).status).toBe("failed");
    } finally {
      ws.dispose();
    }
  });

  it("test generation: a weak suite that misses mutants fails; tests failing on the reference fail", async () => {
    const task = tasks.find((t) => t.evaluator.type === "agent_test_generation")!;
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      mkdirSync(join(ws.dir, "test"));
      writeFileSync(join(ws.dir, "test", "range.test.mjs"), 'import { test } from "node:test"; import assert from "node:assert/strict"; import { parseRange } from "../src/range.mjs";\ntest("basic", () => assert.deepEqual(parseRange("1-2"), [1, 2]));\n');
      const weak = await evaluateAgentWorkspace(task, ws.dir);
      expect(weak.status).toBe("failed");
      expect(weak.detail).toMatch(/mutants not detected/);
      writeFileSync(join(ws.dir, "test", "range.test.mjs"), 'import { test } from "node:test"; import assert from "node:assert/strict";\ntest("wrong", () => assert.equal(1, 2));\n');
      expect((await evaluateAgentWorkspace(task, ws.dir)).detail).toMatch(/reference implementation/);
    } finally {
      ws.dispose();
    }
  });
});

describe("v2 agent tools", () => {
  it("v1 tool set is unchanged; v2 adds search_files and run_tests{files}", () => {
    expect(AGENT_TOOLS.map((t) => t.function.name)).toEqual(["list_files", "read_file", "write_file", "run_tests"]);
    expect(AGENT_TOOLS_V2.map((t) => t.function.name)).toEqual(["list_files", "read_file", "write_file", "search_files", "run_tests"]);
  });

  it("search_files is literal, bounded and confined to the workspace", async () => {
    const task = tasks.find((t) => t.id === "d01-repo-inventory")!;
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      expect(searchFiles(ws.dir, "legacyFormat(", ".", false)).toContain("src/reports/weekly.mjs:");
      expect(searchFiles(ws.dir, ".*", ".", false)).toBe("no matches"); // regex metacharacters are literal
      expect(searchFiles(ws.dir, "MAX_RETRIES", "src/http", false).split("\n")).toHaveLength(3);
      expect(searchFiles(ws.dir, "max_retries", ".", true)).toContain("src/config/defaults.mjs");
      expect(() => searchFiles(ws.dir, "x", "../..", false)).toThrow(/escapes/);
      const call = (name: string, args: unknown) => executeTool(task, ws.dir, { id: "c", type: "function", function: { name, arguments: JSON.stringify(args) } });
      expect(await call("search_files", { pattern: "x", path: "../" })).toMatch(/^error: path escapes/);
      expect(await call("run_tests", {})).toBe("error: no test files found");
    } finally {
      ws.dispose();
    }
  });

  it("run_tests runs the requested files or discovers *.test.mjs, refusing non-test paths", { timeout: 30_000 }, async () => {
    const task = tasks.find((t) => t.id === "d02-cart-discounts")!;
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      const call = (args: unknown) => executeTool(task, ws.dir, { id: "c", type: "function", function: { name: "run_tests", arguments: JSON.stringify(args) } });
      expect(findTestFiles(ws.dir)).toEqual(["test/cart.test.mjs"]);
      expect(await call({})).toMatch(/^TESTS FAILED/);
      expect(await call({ files: ["test/cart.test.mjs"] })).toMatch(/^TESTS FAILED/);
      expect(await call({ files: ["src/cart.mjs"] })).toMatch(/not a test file/);
      expect(await call({ files: ["../x.test.mjs"] })).toMatch(/escapes/);
      expect(await call({ files: ["test/missing.test.mjs"] })).toMatch(/no such file/);
    } finally {
      ws.dispose();
    }
  });
});

describe("v2 report helpers", () => {
  const rec = (strategy: string, taskId: string, run: number, status: RunRecord["status"], extra: Partial<RunRecord> = {}): RunRecord => ({
    strategy, taskId, split: "holdout", category: "code_generation", routedCategory: null, routedComplexity: null, run, status, detail: "",
    modelPerTurn: ["m1", "m2"], decisionIds: [], requestIds: [], turns: 2, toolCalls: 3, retries: 0, ttftMs: 10, latencyMs: 1000,
    inputTokens: 100, outputTokens: 10, reasoningTokens: null, costUsd: null, costKnown: false, finishReason: "stop", startedAt: "", ...extra,
  });

  it("session ids fit Routy's pattern, replace '/', bound length and change per attempt", () => {
    const id = sessionIdFor("abcd1234", "session:adaptive/balanced", "d01-repo-inventory", 1, 1);
    expect(id).toBe("bench-abcd1234-session:adaptive.balanced-d01-repo-inventory-r1-a1");
    expect(SESSION_ID_PATTERN.test(id)).toBe(true);
    expect(sessionIdFor("abcd1234", "session:adaptive/balanced", "d01-repo-inventory", 1, 2)).not.toBe(id);
    const long = sessionIdFor("abcd1234", "fixed:" + "x".repeat(150), "t", 2, 1);
    expect(long.length).toBeLessThanOrEqual(128);
    expect(SESSION_ID_PATTERN.test(long)).toBe(true);
  });

  it("seeded shuffle is reproducible", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it("wilson interval and exact sign test", () => {
    expect(wilson(0, 0)).toBeNull();
    const [lo, hi] = wilson(20, 24)!;
    expect(lo).toBeCloseTo(0.641, 2);
    expect(hi).toBeCloseTo(0.933, 2);
    expect(signTestP(0, 0)).toBeNull();
    expect(signTestP(5, 0)).toBeCloseTo(0.0625, 4);
    expect(signTestP(3, 3)).toBe(1);
  });

  it("pairs by task and run, excluding evaluator errors; taxonomy and unavailable cost", () => {
    const rs = [
      rec("A", "t1", 1, "passed"), rec("B", "t1", 1, "failed"),
      rec("A", "t2", 1, "failed"), rec("B", "t2", 1, "passed"),
      rec("A", "t3", 1, "passed"), rec("B", "t3", 1, "passed"),
      rec("A", "t4", 1, "error", { failureKind: "eval_error" }), rec("B", "t4", 1, "passed"),
      rec("A", "t5", 1, "incomplete", { failureKind: "incomplete_length", modelSwitches: 1 }), rec("B", "t5", 1, "error", { failureKind: "error_infra" }),
    ];
    expect(paired(rs, "A", "B")).toMatchObject({ pairs: 4, wins: 1, losses: 1, bothPass: 1, bothFail: 1 });
    const s = sessionSummary("A", rs.filter((r) => r.strategy === "A"));
    expect(s.runs).toBe(4);
    expect(s.evalErrors).toBe(1);
    expect(s.taxonomy).toMatchObject({ passed: 2, failed: 1, incomplete_length: 1 });
    expect(s.cost.known).toBe(false);
    expect(s.cost.note).toMatch(/unavailable/);
    expect(s.sessionsWithSwitch).toBe(1);
    const b = sessionSummary("B", rs.filter((r) => r.strategy === "B"));
    expect(b.passRateExclInfra).toBe(0.75);
    expect(b.passRate).toBe(0.6);
  });

  // Issue #8: measure what happens after a cut-off, not just whether one happened.
  describe("cut-off replies", () => {
    const rs = [
      rec("A", "t1", 1, "passed", { lengthTruncations: 2, onTruncation: "continue" }),
      rec("A", "t2", 1, "incomplete", { failureKind: "incomplete_length", lengthTruncations: 1, onTruncation: "continue" }),
      rec("A", "t3", 1, "failed", { lengthTruncations: 1, onTruncation: "continue" }),
      rec("A", "t4", 1, "passed", { lengthTruncations: 0, onTruncation: "continue" }),
    ];

    it("counts sessions with a cut-off, those that still passed, those it ended, and cut-off turns", () => {
      expect(cutOffSummary(rs)).toEqual({ sessions: 3, passed: 1, endedByCutOff: 1, turns: 4, policies: ["continue"] });
      expect(sessionSummary("A", rs).cutOffs.sessions).toBe(3);
    });

    it("treats records written before the policy was recorded as end", () => {
      expect(cutOffSummary([rec("A", "t1", 1, "passed")]).policies).toEqual(["end"]);
    });

    it("reports the table per strategy, with the policy", () => {
      const md = renderSessionReport(rs, ["A"], []);
      expect(md).toContain("### Cut-off replies");
      expect(md).toContain("| `A` | continue | 3/4 | 1/3 | 1/3 | 4 |");
    });

    it("refuses to resume a result directory under a different policy", () => {
      expect(truncationPolicyConflict(rs, "continue")).toBeNull();
      expect(truncationPolicyConflict([], "end")).toBeNull();
      expect(truncationPolicyConflict(rs, "end")).toMatch(/used --on-truncation continue, but this run uses end/);
      // The committed 2026-12-07 holdout predates the field: it used end.
      expect(truncationPolicyConflict([rec("A", "t1", 1, "passed")], "continue")).toMatch(/used --on-truncation end/);
      expect(truncationPolicyConflict([rec("A", "t1", 1, "passed")], "end")).toBeNull();
    });
  });

  // Regression (dev run 2026-12-07): one session without token counts blanked every strategy-level total.
  describe("token totals with partially missing telemetry", () => {
    const rs = [
      rec("A", "t1", 1, "passed", { inputTokens: 100, outputTokens: 10, reasoningTokens: 5, tokenCoverage: { turnsWithUsage: 2, turns: 2 } }),
      rec("A", "t2", 1, "passed", { inputTokens: 300, outputTokens: 30, reasoningTokens: 7, tokenCoverage: { turnsWithUsage: 2, turns: 2 } }),
      // Timed out on turn 3: the two completed turns reported usage, the third did not.
      rec("A", "t3", 1, "error", { failureKind: "error_infra", inputTokens: 50, outputTokens: 5, reasoningTokens: null, tokenCoverage: { turnsWithUsage: 2, turns: 3 } }),
      // A v1-style record with no usage at all.
      rec("A", "t4", 1, "failed", { inputTokens: null, outputTokens: null, reasoningTokens: null }),
    ];

    it("partialTotal sums known values, never treats missing as zero, and flags lower bounds", () => {
      expect(partialTotal(rs.slice(0, 2), (r) => r.inputTokens)).toEqual({ value: 400, complete: true, runsWithValue: 2, runs: 2 });
      expect(partialTotal(rs, (r) => r.inputTokens)).toEqual({ value: 450, complete: false, runsWithValue: 3, runs: 4 });
      expect(partialTotal([rs[3]!], (r) => r.inputTokens)).toEqual({ value: null, complete: false, runsWithValue: 0, runs: 1 });
      expect(partialTotal([], (r) => r.inputTokens)).toEqual({ value: null, complete: true, runsWithValue: 0, runs: 0 });
      expect(fmtPartial(450, false)).toBe("≥450");
      expect(fmtPartial(400, true)).toBe("400");
      expect(fmtPartial(null, false)).toBe("–");
    });

    it("session summary keeps other sessions' tokens and marks the total as a lower bound", () => {
      const s = sessionSummary("A", rs);
      expect(s.inputTokens).toBe(450);
      expect(s.outputTokens).toBe(45);
      expect(s.reasoningTokens).toBe(12);
      expect(s.tokensPartial).toBe(true);
      expect(s.tokenSessionsComplete).toBe(2);
      expect(s.tokensPerSuccess).toBe((450 + 45) / 2);
      const complete = sessionSummary("A", rs.slice(0, 2));
      expect(complete).toMatchObject({ inputTokens: 400, tokensPartial: false, tokenSessionsComplete: 2, tokensPerSuccess: 220 });
      const none = sessionSummary("A", [rs[3]!]);
      expect(none).toMatchObject({ inputTokens: null, outputTokens: null, tokensPerSuccess: null });
    });

    it("the rendered report shows ≥ for partial totals and names the affected sessions; cost stays unavailable", () => {
      const md = renderSessionReport(rs, ["A"], []);
      expect(md).toContain("| ≥450 | ≥45 | ≥12 |");
      expect(md).toMatch(/lower bound: 2 session\(s\).*`A` t3 r1 \(2\/3 turns\).*`A` t4 r1 \(no usage\)/);
      expect(md).toMatch(/\| unavailable \|/);
    });

    it("v1 summary: tokens per success is a lower bound, not null, when a run lacks counts", () => {
      const s = summarize("A", rs, new Set());
      expect(s.tokensPerSuccess).toBe((450 + 45) / 2);
      expect(s.tokensPerSuccessPartial).toBe(true);
      expect(summarize("A", rs.slice(0, 2), new Set())).toMatchObject({ tokensPerSuccess: 220, tokensPerSuccessPartial: false });
      expect(summarize("A", [rs[3]!], new Set()).tokensPerSuccess).toBeNull();
    });
  });

  describe("request timeout and slow requests", () => {
    it("one 600 s per-request timeout; slow threshold 300 s", () => {
      expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(600_000);
      expect(SLOW_REQUEST_MS).toBe(300_000);
    });

    it("counts only requests strictly over the threshold, with 1-based turn numbers", () => {
      const turns = [
        { latencyMs: 1_000, executedModel: "m1" },
        { latencyMs: 300_000, executedModel: "m1" },
        { latencyMs: 300_001, executedModel: "m2" },
        { latencyMs: 599_999.6, executedModel: null },
      ];
      expect(slowTurnsOf(turns)).toEqual([
        { turn: 3, model: "m2", latencyMs: 300_001 },
        { turn: 4, model: null, latencyMs: 600_000 },
      ]);
      expect(slowTurnsOf([])).toEqual([]);
    });

    it("the report lists slow requests per strategy and in detail", () => {
      const rs = [
        rec("A", "t1", 1, "passed", { slowTurns: [{ turn: 3, model: "m2", latencyMs: 412_000 }], maxTurnLatencyMs: 412_000 }),
        rec("A", "t2", 1, "passed", { maxTurnLatencyMs: 2_000 }),
      ];
      const s = sessionSummary("A", rs);
      expect(s).toMatchObject({ slowRequests: 1, sessionsWithSlowRequest: 1, maxRequestMs: 412_000 });
      const md = renderSessionReport(rs, ["A"], []);
      expect(md).toContain("### Requests over 300 s");
      expect(md).toContain("| `A` | 1 | 1/2 | 412.0 s |");
      expect(md).toContain("- `A` t1 run 1, turn 3: m2, 412.0 s (session passed)");
    });

    it("report metadata states the limits", () => {
      const meta = {
        datasetVersion: "v2", split: "holdout", runs: 2, startedAt: "a", finishedAt: "b", gitSha: "sha", gitDirty: false, configHashes: {},
        qualityScores: { present: true, datasetVersion: "v1+v2", gitSha: null, sources: {} }, servableModels: [], strategies: ["A"], skipped: [],
        temperature: 0, baseUrl: "http://x", node: "v24", notes: [],
        limits: { requestTimeoutMs: 600_000, clientRetries: 4, timeoutsRetried: false, slowRequestThresholdMs: 300_000, sessionBudget: "each task's timeoutMs" },
      } satisfies ReportMeta;
      const md = renderReport(meta, [rec("A", "t1", 1, "passed")], [summarize("A", [rec("A", "t1", 1, "passed")], new Set())], null);
      expect(md).toContain("per-request client timeout 600 s for every strategy and model (4 client retries on 429/network; client timeouts are not retried)");
      expect(md).toContain("requests over 300 s are reported separately");
      expect(md).toContain("- Concurrency: 1 session(s) at once");
      const concurrent = renderReport({ ...meta, concurrency: 3 }, [rec("A", "t1", 1, "passed")], [summarize("A", [rec("A", "t1", 1, "passed")], new Set())], null);
      expect(concurrent).toContain("- Concurrency: 3 session(s) at once (never two on the same fixed model");
      const withTurnRetries = renderReport({ ...meta, limits: { ...meta.limits, turnInfraRetries: 2 } }, [rec("A", "t1", 1, "passed")], [summarize("A", [rec("A", "t1", 1, "passed")], new Set())], null);
      expect(withTurnRetries).toContain("4 client retries on 429/network, 2 same-turn retries on a pre-content 503/504/provider timeout; client timeouts are not retried");
      expect(md).not.toContain("Cut-off replies:");
      for (const policy of ["continue", "end"] as const) {
        const withPolicy = renderReport({ ...meta, onTruncation: policy }, [rec("A", "t1", 1, "passed")], [summarize("A", [rec("A", "t1", 1, "passed")], new Set())], null);
        expect(withPolicy).toContain(`- Cut-off replies: \`--on-truncation ${policy}\``);
      }
    });
  });

  it("session actions prefer the gateway's persisted decisions over response headers", () => {
    const fromDb = rec("A", "t1", 1, "passed", {
      sessionActions: ["initial", "retain", "retain"],
      routing: { selectedModels: [], fallbacks: 1, qualitySources: [], sessionActions: ["initial", "retain", "forced_switch"] },
    });
    expect(sessionActionsOf(fromDb)).toEqual({ actions: ["initial", "retain", "forced_switch"], source: "gateway_telemetry" });
    const headersOnly = rec("A", "t2", 1, "passed", { sessionActions: ["initial", "retain"] });
    expect(sessionActionsOf(headersOnly)).toEqual({ actions: ["initial", "retain"], source: "response_headers" });
    const unenriched = rec("A", "t3", 1, "passed", { sessionActions: ["initial"], routing: { selectedModels: [], fallbacks: 0, qualitySources: [], sessionActions: ["none"] } });
    expect(sessionActionsOf(unenriched).source).toBe("response_headers");
    const s = sessionSummary("A", [fromDb, headersOnly]);
    expect(s.sessionActions).toEqual({ initial: 2, retain: 2, forced_switch: 1 });
    expect(s.sessionActionsSource).toBe("mixed");
  });

  it("merged quality-score files (v1+v2) load", () => {
    const m = { a: { overall: { passed: 1, total: 2 }, categories: {} } };
    expect(
      qualityScoresFileSchema.safeParse({ version: "1", generatedAt: "x", source: "benchmark_dev", datasetVersion: "v1+v2", split: "dev", models: m, datasets: { v1: { gitSha: "s", models: m }, v2: { gitSha: "s", models: m } } }).success,
    ).toBe(true);
  });
});

describe("agent loop: replies cut off at max_tokens", () => {
  const task = tasks.find((t) => t.id === "h04-glob-match")!;
  const res = (over: Partial<ChatResult>): ChatResult => ({
    ok: true, httpStatus: 200, content: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: null, ttftMs: 1, latencyMs: 1, retries: 0,
    requestId: null, executedModel: "m", provider: "p", routingMode: "fixed", decisionId: null, sessionAction: null, sessionId: null, ...over,
  });
  const listCall = { id: "c1", type: "function" as const, function: { name: "list_files", arguments: "{}" } };
  /** Scripted client; records the messages it was sent on every turn. */
  function scripted(replies: ChatResult[]) {
    const sent: Array<Array<Record<string, unknown>>> = [];
    const client = { chat: async (body: { messages: Array<Record<string, unknown>> }) => { sent.push(structuredClone(body.messages)); return replies.shift() ?? res({ content: "done" }); } };
    return { client: client as unknown as RoutyClient, sent };
  }

  // Issue #8: continue is the default; end is the strict rule of the committed 2026-12-07 v2 holdout.
  it("defaults to continue", async () => {
    expect(DEFAULT_TRUNCATION_POLICY).toBe("continue");
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      const { client, sent } = scripted([res({ finishReason: "length" }), res({ content: "done" })]);
      const out = await runAgent(client, task, ws.dir, { model: "m" });
      expect(out).toMatchObject({ endedBy: "final_answer", lengthTruncations: 1 });
      expect(sent[1]!.at(-1)).toEqual({ role: "user", content: TRUNCATION_CONTINUE_PROMPT });
    } finally {
      ws.dispose();
    }
  });

  it("end: the first cut-off reply without tool calls ends the session as truncated", async () => {
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      const { client, sent } = scripted([res({ toolCalls: [listCall], finishReason: "tool_calls" }), res({ finishReason: "length" })]);
      const out = await runAgent(client, task, ws.dir, { model: "m" }, { onTruncation: "end" });
      expect(out).toMatchObject({ endedBy: "truncated", lengthTruncations: 1 });
      expect(sent).toHaveLength(2);
    } finally {
      ws.dispose();
    }
  });

  it("continue: asks the model to continue, without an empty assistant message, and counts the turn", async () => {
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      const { client, sent } = scripted([res({ finishReason: "length" }), res({ finishReason: "length", content: "partial" }), res({ content: "done" })]);
      const out = await runAgent(client, task, ws.dir, { model: "m" }, { onTruncation: "continue" });
      expect(out).toMatchObject({ endedBy: "final_answer", lengthTruncations: 2, finalContent: "done" });
      expect(out.turns).toHaveLength(3);
      const second = sent[1]!;
      expect(second.at(-1)).toEqual({ role: "user", content: TRUNCATION_CONTINUE_PROMPT });
      expect(second.some((m) => m["role"] === "assistant")).toBe(false); // empty cut-off reply not echoed back
      const third = sent[2]!;
      expect(third.slice(-2)).toEqual([{ role: "assistant", content: "partial" }, { role: "user", content: TRUNCATION_CONTINUE_PROMPT }]);
    } finally {
      ws.dispose();
    }
  });

  it("continue: repeated cut-offs still stop at the turn limit", async () => {
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      const max = agentMaxTurns(task);
      const { client } = scripted(Array.from({ length: max + 5 }, () => res({ finishReason: "length" })));
      const out = await runAgent(client, task, ws.dir, { model: "m" }, { onTruncation: "continue" });
      expect(out).toMatchObject({ endedBy: "max_turns", lengthTruncations: max });
    } finally {
      ws.dispose();
    }
  });

  it("a cut-off reply that still carried tool calls runs the tools in both modes", async () => {
    for (const mode of ["end", "continue"] as const) {
      const ws = createWorkspace(join(task.dir, "workspace"));
      try {
        const { client } = scripted([res({ toolCalls: [listCall], finishReason: "length" }), res({ content: "done" })]);
        const out = await runAgent(client, task, ws.dir, { model: "m" }, { onTruncation: mode });
        expect(out).toMatchObject({ endedBy: "final_answer", lengthTruncations: 1, toolCallCount: 1 });
      } finally {
        ws.dispose();
      }
    }
  });

  describe("session transcript (#9)", () => {
    it("records the prompts, each reply with its reasoning and tool-call arguments, and each tool result", async () => {
      const ws = createWorkspace(join(task.dir, "workspace"));
      try {
        const { client, sent } = scripted([
          res({ toolCalls: [listCall], finishReason: "tool_calls", reasoning: "look around first", content: "", usage: { prompt_tokens: 10, completion_tokens: 5, reasoning_tokens: 3 }, requestId: "req_1", sessionAction: "initial" }),
          res({ content: "done", reasoning: "finished" }),
        ]);
        const out = await runAgent(client, task, ws.dir, { model: "m" });
        expect(out.transcript.map((e) => e.role)).toEqual(["system", "user", "assistant", "tool", "assistant"]);
        expect(out.transcript[1]).toEqual({ role: "user", content: task.renderedPrompt });
        expect(out.transcript[2]).toMatchObject({
          turn: 1, reasoning: "look around first", finishReason: "tool_calls", model: "m", requestId: "req_1", sessionAction: "initial",
          tool_calls: [{ id: "c1", name: "list_files", arguments: "{}" }], usage: { prompt: 10, completion: 5, reasoning: 3 },
        });
        expect(out.transcript[3]).toMatchObject({ role: "tool", turn: 1, tool_call_id: "c1", name: "list_files" });
        expect((out.transcript[3] as { content: string }).content).toContain("package.json");
        expect(out.transcript[4]).toMatchObject({ turn: 2, content: "done", reasoning: "finished", finishReason: "stop" });
        // The transcript never reaches the model: the second request carries only the usual messages.
        expect(sent[1]!.map((m) => m["role"])).toEqual(["system", "user", "assistant", "tool"]);
        expect(sent[1]!.some((m) => "reasoning" in m || "turn" in m)).toBe(false);
      } finally {
        ws.dispose();
      }
    });

    it("keeps the final cut-off reply (end) and the continue prompt (continue)", async () => {
      for (const mode of ["end", "continue"] as const) {
        const ws = createWorkspace(join(task.dir, "workspace"));
        try {
          const { client } = scripted([res({ finishReason: "length", reasoning: "r".repeat(50) }), res({ content: "done" })]);
          const out = await runAgent(client, task, ws.dir, { model: "m" }, { onTruncation: mode });
          expect(out.transcript[2]).toMatchObject({ role: "assistant", turn: 1, finishReason: "length", reasoning: "r".repeat(50) });
          if (mode === "end") expect(out.transcript).toHaveLength(3);
          else expect(out.transcript[3]).toEqual({ role: "user", turn: 1, content: TRUNCATION_CONTINUE_PROMPT, kind: "truncation_continue" });
        } finally {
          ws.dispose();
        }
      }
    });

    it("records a failed turn with its error", async () => {
      const ws = createWorkspace(join(task.dir, "workspace"));
      try {
        const { client } = scripted([res({ ok: false, httpStatus: 504, errorCode: "provider_timeout", errorMessage: "slow", executedModel: "m" })]);
        const out = await runAgent(client, task, ws.dir, { model: "m" });
        expect(out.endedBy).toBe("error");
        expect(out.transcript.at(-1)).toMatchObject({ role: "error", turn: 1, code: "provider_timeout", message: "slow", httpStatus: 504, model: "m" });
      } finally {
        ws.dispose();
      }
    });
  });
});
