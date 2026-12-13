import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classifyTask } from "../../../src/core/routing/classification/task-classifier.js";
import { extractFeatures } from "../../../src/core/routing/features/feature-extractor.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";

// H-46: the OpenCode field test's fixtures stay consistent: each task's hidden tests pass on its
// reference solution and fail on the starting workspace, and the pass criteria are evaluated
// correctly. The live run itself (OpenCode + an upstream) is experiments/opencode-auto-routing/run.sh.

const ROOT = "experiments/opencode-auto-routing";
const TASKS = ["easy", "medium", "hard"] as const;
const scratch = mkdtempSync(join(tmpdir(), "routy-field-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Run a task's hidden tests against a workspace (optionally with the reference solution on top). */
function hiddenTests(task: string, withReference: boolean): { pass: number; fail: number } {
  const dir = join(scratch, `${task}-${withReference ? "reference" : "workspace"}`);
  cpSync(join(ROOT, "tasks", task, "workspace"), dir, { recursive: true });
  if (withReference) cpSync(join(ROOT, "tasks", task, "reference"), dir, { recursive: true });
  mkdirSync(join(dir, "hidden"));
  for (const f of readdirSync(join(ROOT, "tasks", task, "hidden"))) cpSync(join(ROOT, "tasks", task, "hidden", f), join(dir, "hidden", f));
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "hidden/*.test.mjs"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  const count = (k: string) => Number(new RegExp(`^# ${k} (\\d+)`, "m").exec(r.stdout)?.[1] ?? NaN);
  return { pass: count("pass"), fail: count("fail") };
}

describe("OpenCode field test fixtures (H-46)", () => {
  it.each(TASKS)("%s: has a prompt, a workspace, hidden tests, a reference solution and the expected routing", (task) => {
    const dir = join(ROOT, "tasks", task);
    for (const p of ["prompt.txt", "expected.json", "workspace/package.json", "hidden", "reference"]) expect(existsSync(join(dir, p)), p).toBe(true);
    expect(readFileSync(join(dir, "prompt.txt"), "utf8").trim().length).toBeGreaterThan(40);
  });

  it.each(TASKS)("%s: the reference solution passes every hidden test", (task) => {
    const expected = JSON.parse(readFileSync(join(ROOT, "tasks", task, "expected.json"), "utf8")) as { hiddenTests: number };
    expect(hiddenTests(task, true)).toEqual({ pass: expected.hiddenTests, fail: 0 });
  });

  it.each(TASKS)("%s: the starting workspace does not (the task is not already done)", (task) => {
    const r = hiddenTests(task, false);
    expect(r.pass).toBe(0);
    expect(r.fail).toBeGreaterThan(0);
  });

  it.each(TASKS)("%s: the prompt is classified as the expected category", (task) => {
    const expected = JSON.parse(readFileSync(join(ROOT, "tasks", task, "expected.json"), "utf8")) as { expectedCategory: string };
    const content = readFileSync(join(ROOT, "tasks", task, "prompt.txt"), "utf8");
    const f = extractFeatures({ requestId: "r", stream: true, constraints: {}, messages: [{ role: "user", content }] }, parseRoutingConfig({}).features);
    expect(classifyTask(f).primaryCategory).toBe(expected.expectedCategory);
  });

  it("the OpenCode config has both version shapes, routy/auto only, and no session header of its own", () => {
    const config = (major: number) =>
      JSON.parse(spawnSync(process.execPath, [join(ROOT, "opencode-config.mjs"), String(major), "http://127.0.0.1:4000/v1", "8192"], { encoding: "utf8" }).stdout);
    const v2 = config(2);
    const v1 = config(1);
    expect(v2.providers.routy.settings.baseURL).toBe("http://127.0.0.1:4000/v1");
    expect(v1.provider.routy).toMatchObject({ npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:4000/v1" } });
    for (const c of [v1, v2]) {
      expect(c.model).toBe("routy/auto");
      expect(JSON.stringify(c).toLowerCase()).not.toContain("session");
    }
    expect(v1.provider.routy.models.auto.limit.output).toBe(8192);
  });
});

const python = spawnSync("python3", ["--version"]).status === 0;

describe.skipIf(!python)("field test pass criteria (summarize.py, H-46)", () => {
  const turn = (over: Record<string, unknown> = {}) => ({
    request_id: "req",
    session_id: "ses_1",
    session_action: "retain",
    selected_model: "nim-minimax-m3.1-flash",
    executed_model: "nim-minimax-m3.1-flash",
    complexity_score: 3,
    quality_score: 0.922,
    status: "success",
    finish_reason: "tool_calls",
    tool_call_count: 1,
    request_had_tools: true,
    output_started: true,
    ...over,
  });
  const good = {
    easy: [turn({ session_action: "initial", complexity_score: 3 }), turn({ complexity_score: 3.5, finish_reason: "stop", tool_call_count: 0 })],
    medium: [turn({ session_action: "initial", complexity_score: 3 }), turn({ complexity_score: 4.75 }), turn({ finish_reason: "stop", tool_call_count: 0 })],
    hard: [turn({ session_action: "initial", complexity_score: 3 }), turn({ complexity_score: 4.75 }), turn({ finish_reason: "stop", tool_call_count: 0 })],
  };

  function summarize(rows: Record<string, unknown[]>) {
    const run = mkdtempSync(join(scratch, "run-"));
    for (const task of Object.keys(rows)) {
      mkdirSync(join(run, task));
      writeFileSync(join(run, task, "meta.json"), JSON.stringify({ task, started: "x", ended: "y", exitCode: 0, hidden: { pass: 1, fail: 0 } }));
    }
    writeFileSync(join(run, "rows.json"), JSON.stringify(rows));
    return spawnSync("python3", ["-I", join(ROOT, "summarize.py"), run, "--rows", join(run, "rows.json")], { encoding: "utf8" });
  }

  it("passes a run that meets all four criteria", () => {
    const r = summarize(good);
    expect(r.stdout).not.toContain("[FAIL]");
    expect(r.status).toBe(0);
  });

  it.each([
    ["1. every turn carries a session id", { ...good, easy: [...good.easy, turn({ session_id: null })] }],
    ["2. hard task anchors", { ...good, hard: [turn({ session_action: "initial", selected_model: "nim-laguna-xs", quality_score: 0.81 }), ...good.hard.slice(1)] }],
    ["3. easy complexity below medium", { ...good, easy: [turn({ session_action: "initial", complexity_score: 6.5 })] }],
    ["4. no run ends on a stall", { ...good, medium: [...good.medium, turn({ status: "error", error_code: "provider_timeout", output_started: true })] }],
    ["4. no run ends on a stall", { ...good, hard: [...good.hard, turn({ finish_reason: "length", tool_call_count: 0, reasoning_tokens: 16_383 })] }],
  ])("fails criterion %s", (criterion, rows) => {
    const r = summarize(rows as Record<string, unknown[]>);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(new RegExp(`\\[FAIL\\] ${criterion.replace(/[.]/g, "\\.")}`));
  });
});
