import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolDefinition } from "../../../src/core/inference/inference.types.js";
import { estimateComplexity } from "../../../src/core/routing/complexity/complexity-estimator.js";
import { extractFeatures } from "../../../src/core/routing/features/feature-extractor.js";
import { analyzeTaskText, isContinuation, reportsFailingTests } from "../../../src/core/routing/features/message-analyzer.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";

const cfg = parseRoutingConfig({});

describe("follow-up steps are not subtasks (R-41)", () => {
  it.each([
    ["Add a slugify function to src/slug.js, add tests for it in test/slug.test.js, then run the tests with npm test.", 1],
    ["Add a function to src/a.js. Also add tests. Then run npm test and make sure they pass.", 2],
    ["Fix the bug, then verify it with the test suite and report the result.", 1],
    ["Implement a scheduler. Steps:\n1. design\n2. implement\n3. test\n4. Run npm test", 3],
  ])("%s -> %i", (text, n) => {
    expect(analyzeTaskText(text).subtaskCount).toBe(n);
  });

  it("still counts real steps", () => {
    expect(analyzeTaskText("Parse the file, then compute the totals, and finally write a report.").subtaskCount).toBe(3);
    expect(analyzeTaskText("Refactor the parser. Also add a --json flag. Then update the README.").subtaskCount).toBe(3);
  });
});

describe("what the agent reads (R-41)", () => {
  it.each([
    "# tests 5\n# pass 2\n# fail 3",
    "not ok 4 - parses ranges",
    " FAIL  src/limiter.test.js",
    "Tests:       2 failed, 8 passed, 10 total",
    "  3 failing",
    "✖ rejects bursts above the limit",
    "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal",
  ])("reports failing tests: %s", (out) => expect(reportsFailingTests(out)).toBe(true));

  it.each(["# tests 5\n# pass 5\n# fail 0", "Tests: 0 failed, 10 passed", "All 12 tests passed", "ok 1 - parses ranges"])("does not: %s", (out) =>
    expect(reportsFailingTests(out)).toBe(false),
  );

  it("recognises bare continuations only", () => {
    for (const t of ["continue", "Continue.", "go on", "ok", "yes!"]) expect(isContinuation(t)).toBe(true);
    for (const t of ["continue with the parser", "yes, and add tests", "next, implement the CLI"]) expect(isContinuation(t)).toBe(false);
  });

  it("reads the task from the first user message after a bare 'continue'", () => {
    const f = extractFeatures(
      {
        requestId: "r",
        stream: true,
        constraints: {},
        messages: [
          { role: "user", content: "Implement src/limiter.js according to the specification in README.md." },
          { role: "assistant", content: "I'll start." },
          { role: "user", content: "continue" },
        ],
      },
      cfg.features,
    );
    expect(f.taskFromFirstUserMessage).toBe(true);
    expect(f.codeGenerationIntent).toBe(true);
  });
});

// ---- Field test F3: the three tasks inside OpenCode, turn by turn ---------------------------

const HARNESS: ChatMessage = { role: "system", content: "You are opencode, an interactive CLI agent for software engineering tasks. ".repeat(600) };
const TOOLS: ToolDefinition[] = ["bash", "read", "write", "edit", "glob", "grep", "list", "todowrite"].map((name) => ({
  type: "function",
  function: { name, description: `The ${name} tool. `.repeat(60), parameters: { type: "object", properties: { path: { type: "string" } } } },
}));
let callId = 0;
/** One agent step: the assistant calls a tool and gets its output back. */
const step = (tool: string, output: string): ChatMessage[] => {
  const id = `c${++callId}`;
  return [
    { role: "assistant", content: null, toolCalls: [{ id, type: "function", function: { name: tool, arguments: "{}" } }] },
    { role: "tool", toolCallId: id, content: output },
  ];
};
const SMALL_FILE = "export function capitalize(s) {\n  return s.charAt(0).toUpperCase() + s.slice(1);\n}\n";
const SPEC = "## Rate limiter\n\nThe limiter admits at most `limit` calls per `windowMs` per key. Bursts above the limit are queued in order, never dropped, and a queued call whose deadline passes is rejected with a RateLimitError carrying retryAfterMs. ".repeat(40);
const LONG_SPEC = SPEC.repeat(3);

const TASKS: Record<"easy" | "medium" | "hard", { prompt: string; steps: ChatMessage[][] }> = {
  easy: {
    prompt: "Add a slugify(text) function to src/strings.js that lowercases the text, trims it and joins words with hyphens. Add tests for it in test/strings.test.js, then run the tests with npm test.",
    steps: [step("read", SMALL_FILE), step("write", "Wrote src/strings.js"), step("write", "Wrote test/strings.test.js"), step("bash", "# tests 4\n# pass 4\n# fail 0")],
  },
  medium: {
    prompt: "Implement src/limiter.js according to the specification in README.md, so that the hidden tests pass. Run npm test when you are done.",
    steps: [step("read", SPEC), step("bash", "not ok 2 - queues bursts in order\n# tests 6\n# pass 4\n# fail 2"), step("edit", "Edited src/limiter.js"), step("bash", "# tests 6\n# pass 6\n# fail 0")],
  },
  hard: {
    prompt: "Implement src/scheduler.js according to the specification in README.md, so that the hidden tests pass. Run npm test when you are done.",
    steps: [step("read", LONG_SPEC), step("bash", "not ok 1 - runs jobs\nnot ok 2 - retries\n# fail 7"), step("edit", "Edited src/scheduler.js"), step("bash", "# fail 3")],
  },
};

/** Complexity score of every turn: the anchoring turn, then one turn after each tool result. */
function sessionScores(task: (typeof TASKS)[keyof typeof TASKS]): number[] {
  const scores: number[] = [];
  const messages: ChatMessage[] = [HARNESS, { role: "user", content: task.prompt }];
  for (let i = 0; i <= task.steps.length; i++) {
    const f = extractFeatures({ requestId: "r", stream: true, constraints: {}, messages: [...messages], tools: TOOLS }, cfg.features);
    scores.push(estimateComplexity(f, cfg.complexity).score);
    if (i < task.steps.length) messages.push(...task.steps[i]!);
  }
  return scores;
}

describe("field test F3: complexity follows the task, not the wording (R-41)", () => {
  const easy = sessionScores(TASKS.easy);
  const medium = sessionScores(TASKS.medium);
  const hard = sessionScores(TASKS.hard);

  it("the easy task is never scored above the medium task, and below it once the agent has read the spec", () => {
    expect(easy[0]).toBeLessThanOrEqual(medium[0]!);
    for (let i = 1; i < easy.length; i++) expect(easy[i], `turn ${i + 1}`).toBeLessThan(medium[i]!);
    expect(Math.max(...easy)).toBeLessThan(Math.max(...medium));
  });

  it("the hard task peaks at least as high as the medium one", () => {
    expect(Math.max(...hard)).toBeGreaterThanOrEqual(Math.max(...medium));
  });

  it("the easy task's bare prompt no longer counts 'then run the tests' as a subtask", () => {
    const f = extractFeatures({ requestId: "r", stream: true, constraints: {}, messages: [{ role: "user", content: TASKS.easy.prompt }] }, cfg.features);
    expect(f.subtaskCount).toBe(1);
  });
});
