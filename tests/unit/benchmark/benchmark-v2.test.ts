import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_TOOLS, AGENT_TOOLS_V2, executeTool, findTestFiles, searchFiles } from "../../../benchmarks/lib/agent.js";
import { evaluateAgentWorkspace } from "../../../benchmarks/lib/evaluate.js";
import { createWorkspace } from "../../../benchmarks/lib/sandbox.js";
import { mulberry32, paired, SESSION_ID_PATTERN, sessionIdFor, sessionSummary, signTestP, wilson } from "../../../benchmarks/lib/report-v2.js";
import type { RunRecord } from "../../../benchmarks/lib/report.js";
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

  it("merged quality-score files (v1+v2) load", () => {
    const m = { a: { overall: { passed: 1, total: 2 }, categories: {} } };
    expect(
      qualityScoresFileSchema.safeParse({ version: "1", generatedAt: "x", source: "benchmark_dev", datasetVersion: "v1+v2", split: "dev", models: m, datasets: { v1: { gitSha: "s", models: m }, v2: { gitSha: "s", models: m } } }).success,
    ).toBe(true);
  });
});
