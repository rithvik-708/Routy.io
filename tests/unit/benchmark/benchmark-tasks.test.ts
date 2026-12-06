import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { executeTool } from "../../../benchmarks/lib/agent.js";
import { evaluateAgentWorkspace, evaluateChat, extractAnswer, extractCode, extractJson, normalizeAnswer, parseNumber } from "../../../benchmarks/lib/evaluate.js";
import { createWorkspace, resolveInside, runNodeTests } from "../../../benchmarks/lib/sandbox.js";
import { loadTasks } from "../../../benchmarks/lib/tasks.js";

const tasks = loadTasks("v1");

describe("benchmark dataset v1", () => {
  it("has 24 tasks split 12 dev / 12 holdout with the same category mix", () => {
    expect(tasks).toHaveLength(24);
    const mix = (split: string) =>
      tasks
        .filter((t) => t.split === split)
        .map((t) => t.category)
        .sort();
    expect(mix("dev")).toHaveLength(12);
    expect(mix("dev")).toEqual(mix("holdout"));
    expect(new Set(tasks.map((t) => t.id)).size).toBe(24);
  });

  it("covers every category the spec requires", () => {
    const cats = new Set(tasks.map((t) => t.category));
    for (const c of ["simple_qa", "general_reasoning", "code_generation", "code_debugging", "code_review", "mathematics", "structured_output", "tool_orchestration", "long_context"]) {
      expect(cats.has(c as never)).toBe(true);
    }
  });
});

describe("evaluator self-test: every reference passes, every wrong answer fails", { timeout: 60_000 }, () => {
  for (const task of tasks.filter((t) => t.kind === "chat")) {
    it(task.id, async () => {
      const ref = await evaluateChat(task, readFileSync(join(task.dir, "reference.md"), "utf8"));
      expect(ref.status, `${ref.detail}\n${ref.testOutput ?? ""}`).toBe("passed");
      const wrong = await evaluateChat(task, readFileSync(join(task.dir, "wrong.md"), "utf8"));
      expect(wrong.status, wrong.detail).not.toBe("passed");
    });
  }
  for (const task of tasks.filter((t) => t.kind === "agent")) {
    it(`${task.id} (agent: pristine workspace fails, reference overlay passes)`, async () => {
      const ws = createWorkspace(join(task.dir, "workspace"));
      try {
        expect((await evaluateAgentWorkspace(task, ws.dir)).status).toBe("failed");
        cpSync(join(task.dir, "reference"), ws.dir, { recursive: true });
        const r = await evaluateAgentWorkspace(task, ws.dir);
        expect(r.status, r.testOutput).toBe("passed");
      } finally {
        ws.dispose();
      }
    });
  }

  it("agent evaluation restores tampered test files before running them", async () => {
    const task = tasks.find((t) => t.kind === "agent")!;
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      if (task.evaluator.type !== "agent_tests") throw new Error();
      // An agent that "fixes" the tests by gutting them must still fail.
      writeFileSync(join(ws.dir, task.evaluator.tests[0]!), 'import { test } from "node:test"; test("ok", () => {});\n');
      expect((await evaluateAgentWorkspace(task, ws.dir)).status).toBe("failed");
    } finally {
      ws.dispose();
    }
  });
});

describe("answer extraction", () => {
  it("takes the last ANSWER line, ignoring reasoning blocks and markdown", () => {
    expect(extractAnswer("ANSWER: 1\nwait\n**Answer:** 2")).toBe("2");
    expect(extractAnswer("<think>ANSWER: 9</think>\nThe result.\nANSWER: 3")).toBe("3");
    expect(extractAnswer("no marker")).toBeUndefined();
    expect(normalizeAnswer("**Cal,Ana , Dee,Ben.**")).toBe("cal, ana, dee, ben");
    expect(parseNumber("$1,234.50")).toBe(1234.5);
    expect(parseNumber("-3 apples")).toBe(-3);
    expect(extractCode("text\n```js\na()\n```\nmore\n```javascript\nb()\n```")).toBe("b()");
    expect(extractJson('Here: ```json\n{"a": {"b": "}"}}\n```')).toEqual({ a: { b: "}" } });
  });
});

describe("sandbox", { timeout: 30_000 }, () => {
  const repoEnv = resolve(".env.example");

  it("model-written tests cannot read files outside the workspace, spawn processes or see API keys", async () => {
    const ws = createWorkspace();
    try {
      writeFileSync(
        join(ws.dir, "canary.test.mjs"),
        `import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("cannot read the repo", () => assert.throws(() => readFileSync(${JSON.stringify(repoEnv)}, "utf8"), { code: "ERR_ACCESS_DENIED" }));
test("cannot spawn", async () => { const cp = await import("node:child_process"); assert.throws(() => cp.execSync("echo hi"), { code: "ERR_ACCESS_DENIED" }); });
test("no secrets in env", () => {
  for (const k of Object.keys(process.env)) assert.ok(!/KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL/i.test(k), k);
});
test("can use its own workspace", () => { assert.ok(readFileSync(new URL("./canary.test.mjs", import.meta.url), "utf8").length > 0); });
`,
      );
      expect(existsSync(repoEnv)).toBe(true);
      process.env["ROUTY_FAKE_SECRET_KEY"] = "should-not-leak";
      const r = await runNodeTests(ws.dir, ["canary.test.mjs"]);
      delete process.env["ROUTY_FAKE_SECRET_KEY"];
      expect(r.passed, r.output).toBe(true);
    } finally {
      ws.dispose();
    }
  });

  it("kills runaway tests at the timeout", async () => {
    const ws = createWorkspace();
    try {
      writeFileSync(join(ws.dir, "loop.test.mjs"), 'import { test } from "node:test"; test("spin", () => { for (;;) {} });\n');
      const r = await runNodeTests(ws.dir, ["loop.test.mjs"], 1_500);
      expect(r.timedOut).toBe(true);
      expect(r.passed).toBe(false);
    } finally {
      ws.dispose();
    }
  });

  it("agent file tools refuse paths that escape the workspace", async () => {
    const ws = createWorkspace();
    try {
      expect(() => resolveInside(ws.dir, "../x")).toThrow();
      expect(() => resolveInside(ws.dir, "a/../../x")).toThrow();
      expect(() => resolveInside(ws.dir, "C:/Windows/win.ini")).toThrow();
      expect(() => resolveInside(ws.dir, "/etc/passwd")).toThrow();
      expect(resolveInside(ws.dir, "src/a.mjs")).toBe(join(ws.dir, "src", "a.mjs"));
      const task = tasks.find((t) => t.kind === "agent")!;
      const call = (name: string, args: unknown) => executeTool(task, ws.dir, { id: "c", type: "function", function: { name, arguments: JSON.stringify(args) } });
      expect(await call("read_file", { path: "../../.env" })).toMatch(/^error: path escapes/);
      expect(await call("write_file", { path: "src/new.mjs", content: "export const x = 1;\n" })).toMatch(/^wrote/);
      expect(await call("read_file", { path: "src/new.mjs" })).toContain("export const x");
      expect(await call("list_files", {})).toContain("src/new.mjs");
      expect(await call("nope", {})).toMatch(/unknown tool/);
    } finally {
      ws.dispose();
    }
  });
});
