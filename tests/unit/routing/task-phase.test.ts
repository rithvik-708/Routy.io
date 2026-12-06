import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../../src/core/inference/inference.types.js";
import { classifyTaskPhase, toolKind } from "../../../src/core/routing/lifecycle/task-phase-classifier.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { makeEngine, req, TOOLS } from "./helpers.js";

const cfg = parseRoutingConfig({}).lifecycle;
let n = 0;
const call = (name: string, args: Record<string, unknown> = {}) => ({ id: `c${++n}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });

function afterTools(calls: Array<ReturnType<typeof call>>, results: string[], history: ChatMessage[] = []): ChatMessage[] {
  return [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "Make the tests pass." },
    ...history,
    { role: "assistant", content: null, toolCalls: calls } as ChatMessage,
    ...calls.map((c, i) => ({ role: "tool", toolCallId: c.id, content: results[i] ?? "" }) as ChatMessage),
  ];
}
const classify = (m: ChatMessage[]) => classifyTaskPhase(m, { cfg, hasTools: true });

describe("tool kinds", () => {
  it("maps OpenCode and benchmark tool names by exact name or name token", () => {
    expect(toolKind("glob", cfg)).toBe("search");
    expect(toolKind("list_files", cfg)).toBe("search");
    expect(toolKind("read_file", cfg)).toBe("read");
    expect(toolKind("edit", cfg)).toBe("write");
    expect(toolKind("apply_patch", cfg)).toBe("write");
    expect(toolKind("bash", cfg)).toBe("exec");
    expect(toolKind("todowrite", cfg)).toBe("plan");
    expect(toolKind("thread_summary", cfg)).toBe("other"); // no substring false positive on "read"
  });
});

describe("task phase classifier", () => {
  it("first turn of an agent task is planning; review and bug reports are recognised", () => {
    expect(classify([{ role: "user", content: "Add a CSV export feature." }]).phase).toBe("planning");
    expect(classify([{ role: "user", content: "Please review this module for issues." }]).phase).toBe("review");
    expect(classify([{ role: "user", content: "The login is broken, fix the bug." }]).phase).toBe("debugging");
  });

  it("searching and listing is repository exploration", () => {
    expect(classify(afterTools([call("glob", { pattern: "**/*.ts" })], ["a.ts\nb.ts"])).phase).toBe("repository_exploration");
    expect(classify(afterTools([call("bash", { command: "ls -la src" })], ["a.ts"])).phase).toBe("repository_exploration");
  });

  it("reading files is code analysis", () => {
    const r = classify(afterTools([call("read", { filePath: "src/a.ts" })], ["export const a = 1"]));
    expect(r.phase).toBe("code_analysis");
    expect(r.confidenceKind).toBe("heuristic");
  });

  it("editing files is implementation", () => {
    expect(classify(afterTools([call("edit", { filePath: "src/a.ts" })], ["ok"])).phase).toBe("implementation");
  });

  it("failing test output is debugging; passing tests after edits is completion", () => {
    expect(classify(afterTools([call("run_tests")], ["TESTS FAILED (exit 1)\nnot ok 1 - adds"])).phase).toBe("debugging");
    expect(classify(afterTools([call("bash", { command: "npm test" })], ["ℹ tests 4\nℹ pass 0\nℹ fail 4"])).phase).toBe("debugging");
    const history: ChatMessage[] = [
      { role: "assistant", content: null, toolCalls: [call("write_file", { path: "src/a.mjs" })] } as ChatMessage,
      { role: "tool", toolCallId: `c${n}`, content: "wrote" } as ChatMessage,
    ];
    expect(classify(afterTools([call("run_tests")], ["ALL TESTS PASSED\nℹ pass 4\nℹ fail 0"], history)).phase).toBe("completion");
    expect(classify(afterTools([call("run_tests")], ["ALL TESTS PASSED\nℹ pass 4\nℹ fail 0"])).phase).toBe("testing");
  });

  it("returns unknown for weak or unrecognised signals", () => {
    expect(classify([]).phase).toBe("unknown");
    expect(classifyTaskPhase([{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "thanks" }], { cfg, hasTools: false }).phase).toBe("unknown");
    expect(classify(afterTools([call("mystery_tool")], ["?"])).phase).toBe("unknown");
  });

  it("is recorded on decisions and never stores message text", async () => {
    const { engine } = makeEngine();
    const d = await engine.decide(req(afterTools([call("edit", { filePath: "secret-name.ts" })], ["SECRET_TOKEN_VALUE"]), { tools: TOOLS }), {
      mode: "intelligent",
      strategy: "balanced",
      decisionId: "rd_p",
    });
    expect(d.taskPhase?.phase).toBe("implementation");
    expect(JSON.stringify(d.taskPhase)).not.toMatch(/SECRET|secret-name/);
  });

  it("can be disabled", async () => {
    const { engine } = makeEngine({ config: { lifecycle: { enabled: false } } });
    const d = await engine.decide(req("hi"), { mode: "intelligent", strategy: "balanced", decisionId: "rd_q" });
    expect(d.taskPhase).toBeUndefined();
  });
});
