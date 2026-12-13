import { describe, expect, it } from "vitest";
import { classifyTask } from "../../../src/core/routing/classification/task-classifier.js";
import { estimateComplexity } from "../../../src/core/routing/complexity/complexity-estimator.js";
import { extractFeatures } from "../../../src/core/routing/features/feature-extractor.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { RoutingRequest } from "../../../src/core/routing/routing.types.js";
import { req, TOOLS } from "./helpers.js";

const cfg = parseRoutingConfig({});
const features = (r: RoutingRequest) => extractFeatures(r, cfg.features);
const classify = (r: RoutingRequest) => classifyTask(features(r));
const complexity = (r: RoutingRequest) => estimateComplexity(features(r), cfg.complexity);

const BUGGY = "```ts\nfunction sum(xs: number[]) {\n  let t = 0;\n  for (let i = 0; i <= xs.length; i++) t += xs[i];\n  return t;\n}\n```";

describe("feature extraction", () => {
  it("handles an empty request", () => {
    const f = features(req([]));
    expect(f.messageCount).toBe(0);
    expect(f.totalChars).toBe(0);
    expect(f.estimatedInputTokens.value).toBe(0);
    expect(f.subtaskCount).toBe(0);
    expect(f.containsCode).toBe(false);
  });

  it("marks token counts as heuristic estimates", () => {
    const f = features(req("What is the capital of France?"));
    expect(f.estimatedInputTokens.method).toBe("heuristic_chars_per_token");
    expect(f.estimatedInputTokens.value).toBe(Math.ceil(30 / 4) + 4);
    expect(f.questionForm).toBe(true);
    expect(f.shortRequest).toBe(true);
  });

  it("detects code, debugging language and file references", () => {
    const f = features(req(`This returns NaN, please fix the bug in src/math.ts:\n${BUGGY}`));
    expect(f.containsCode).toBe(true);
    expect(f.codeBlockCount).toBe(1);
    expect(f.debuggingInstructions).toBe(true);
    expect(f.fileReferences).toBe(true);
  });

  it("detects long context", () => {
    const f = features(req("lorem ipsum ".repeat(7_000)));
    expect(f.longContext).toBe(true);
    expect(f.scanTruncated).toBe(true);
  });

  it("captures tool features and agent-loop state", () => {
    const f = features(
      req(
        [
          { role: "user", content: "Run the tests" },
          { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "run_tests", arguments: "{}" } }] },
          { role: "tool", toolCallId: "c1", content: "2 failing" },
        ],
        { tools: TOOLS, toolChoice: "auto" },
      ),
    );
    expect(f.toolDefinitionCount).toBe(6);
    expect(f.toolSchemaChars).toBeGreaterThan(0);
    expect(f.toolsAvailable).toBe(true);
    expect(f.priorToolCalls).toBe(1);
    expect(f.lastAssistantHasToolCalls).toBe(true);
    expect(f.continuingAgentLoop).toBe(true);
    expect(f.hasToolOutputs).toBe(true);
    expect(f.toolCallRequired).toBe(false);
  });

  it("detects math and structured output requirements", () => {
    expect(features(req("Compute the integral of x^2 from 0 to 3")).containsMath).toBe(true);
    expect(features(req("Return only valid JSON with keys name and age")).structuredOutputRequired).toBe(true);
    expect(features(req("hello", { responseFormat: "json_object" })).structuredOutputRequired).toBe(true);
  });

  it("persists derived values only: no message text in the features", () => {
    const secret = "SuperSecretProjectName fix the deploy key handling";
    const json = JSON.stringify(features(req(secret)));
    expect(json).not.toContain("SuperSecret");
    for (const v of Object.values(features(req(secret)))) {
      expect(["number", "boolean", "object"]).toContain(typeof v);
    }
  });

  it("bounds scanning work on very large inputs", () => {
    const huge = "x".repeat(2_000_000);
    const t0 = performance.now();
    const f = features(req(huge));
    expect(performance.now() - t0).toBeLessThan(500);
    expect(f.totalChars).toBe(2_000_000);
    expect(f.scanTruncated).toBe(true);
  });
});

describe("task classification", () => {
  const cases: Array<[string, RoutingRequest, string]> = [
    ["simple_qa", req("What is the capital of France?"), "simple_qa"],
    ["general_reasoning", req("Explain the trade-offs between optimistic and pessimistic locking, and why one might prefer either."), "general_reasoning"],
    ["code_generation", req("Implement a TypeScript function that parses ISO dates and write unit tests for it."), "code_generation"],
    ["code_debugging", req(`This function crashes with TypeError, fix it:\n${BUGGY}`), "code_debugging"],
    ["code_review", req(`Please review this code and point out code smells:\n${BUGGY}`), "code_review"],
    // Issue #7: there is no generic "coding" label any more; code without a stated intent is code generation.
    ["code without a stated intent", req(BUGGY), "code_generation"],
    ["mathematics", req("Solve for x: 3x + 7 = 22. Show the equation steps."), "mathematics"],
    ["summarization", req(`Summarize the key points of this article:\n${"The quarterly report shows growth. ".repeat(100)}`), "summarization"],
    ["data_extraction", req("Extract all email addresses from the following text: contact a@b.com or c@d.org"), "data_extraction"],
    ["structured_output", req("Give me three fruit names. Respond only in JSON format."), "structured_output"],
    [
      "tool_orchestration",
      req(
        [
          { role: "user", content: "Set up the project" },
          { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "list_files", arguments: "{}" } }] },
          { role: "tool", toolCallId: "c1", content: "package.json" },
        ],
        { tools: TOOLS },
      ),
      "tool_orchestration",
    ],
    ["long_context", req(`${"Background material sentence. ".repeat(3_000)}\nNow continue.`), "long_context"],
  ];
  for (const [name, r, expected] of cases) {
    it(`classifies ${name}`, () => {
      const c = classify(r);
      expect(c.primaryCategory).toBe(expected);
      expect(c.signals.length).toBeGreaterThan(0);
    });
  }

  it("returns unknown with zero confidence when there is no signal", () => {
    const c = classify(req([{ role: "assistant", content: "ok" }]));
    expect(c.primaryCategory).toBe("unknown");
    expect(c.confidence).toBe(0);
  });

  it("reports secondary categories and lower confidence for ambiguous requests", () => {
    const clear = classify(req("What is the capital of France?"));
    const ambiguous = classify(req(`Explain why this fails and summarize the fix:\n${BUGGY}`));
    expect(ambiguous.secondaryCategories.length).toBeGreaterThan(0);
    expect(ambiguous.confidence).toBeLessThan(1);
    expect(clear.confidenceKind).toBe("heuristic");
  });

  it("labels confidence as heuristic, never as a calibrated probability", () => {
    for (const [, r] of cases) {
      const c = classify(r);
      expect(c.confidenceKind).toBe("heuristic");
      expect(c.confidence).toBeGreaterThanOrEqual(0);
      expect(c.confidence).toBeLessThanOrEqual(1);
    }
  });

  it("is deterministic", () => {
    const r = req(`Implement a parser and fix the bug:\n${BUGGY}`);
    expect(classify(r)).toEqual(classify(r));
  });
});

describe("complexity estimation", () => {
  it("rates a simple factual question low", () => {
    const c = complexity(req("What is the capital of France?"));
    expect(c.level).toBe("low");
    expect(c.reasons).toEqual(["no complexity signals"]);
  });

  it("rates explaining an algorithm medium", () => {
    expect(complexity(req("Explain how binary search works")).level).toBe("medium");
  });

  it("rates implementing a concurrent feature high", () => {
    expect(complexity(req("Implement a concurrent job scheduler with retries")).level).toBe("high");
  });

  it("rates complex multi-tool debugging with architecture very_high", () => {
    const c = complexity(
      req(
        [
          {
            role: "user",
            content: `Debug the failing distributed cache in src/cache.ts and src/server.ts. Steps:\n1. reproduce the race condition\n2. fix it\n3. add tests\n${BUGGY}`,
          },
          { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
          { role: "tool", toolCallId: "c1", content: "file contents" },
        ],
        { tools: TOOLS },
      ),
    );
    expect(c.level).toBe("very_high");
    expect(c.reasons.length).toBeGreaterThanOrEqual(4); // prior tool calls no longer add (R-50)
  });

  it("applies thresholds inclusively at the boundary", () => {
    const f = features(req("Explain how binary search works")); // generalReasoning = 1.5 exactly
    const at = estimateComplexity(f, cfg.complexity);
    expect(at.score).toBe(1.5);
    expect(at.level).toBe("medium");
    const below = estimateComplexity(f, parseRoutingConfig({ complexity: { thresholds: { medium: 1.51 } } }).complexity);
    expect(below.level).toBe("low");
  });

  it("uses configurable weights and reports each contribution", () => {
    const custom = parseRoutingConfig({ complexity: { weights: { generalReasoning: 10 } } }).complexity;
    const c = estimateComplexity(features(req("Explain how binary search works")), custom);
    expect(c.level).toBe("very_high");
    expect(c.reasons[0]).toContain("+10");
    expect(c.confidenceKind).toBe("heuristic");
  });
});

// Issue #7 (R-07): the classifier labelled tasks inconsistently and put almost everything in
// high or very_high. Each case is a detector that used to fire on the wrong thing.
describe("classifier and complexity separation (issue #7)", () => {
  const agent = (content: string) => req([{ role: "user", content }], { tools: [...TOOLS, ...TOOLS.slice(0, 2).map((t) => ({ ...t, function: { ...t.function, name: `${t.function.name}_2` } }))] });

  it("never produces the retired generic coding label", () => {
    const inputs = [BUGGY, "see src/a.ts", "Here is my code:\n" + BUGGY + "\nthoughts?", "Refactor src/app.mjs", "what does `x.map(f)` do in `y.ts`?"];
    for (const text of inputs) expect(classify(req(text)).primaryCategory).not.toBe("coding");
  });

  it("does not read specification language as debugging", () => {
    expect(features(req("Write parseDuration(input). Any invalid input must throw an Error.")).debuggingInstructions).toBe(false);
    expect(features(req("Write tests that would fail if any documented behaviour broke.")).debuggingInstructions).toBe(false);
    expect(features(req("Error messages must not change.")).debuggingInstructions).toBe(false);
    expect(features(req("The loader is failing its tests. Find and fix the bugs.")).debuggingInstructions).toBe(true);
    expect(features(req("I keep getting an error when I start the server")).debuggingInstructions).toBe(true);
  });

  it("needs numbers before counting phrases count as maths, and ignores numbers inside code", () => {
    expect(features(req("How many places in src/ call legacyFormat(...)?")).containsMath).toBe(false);
    expect(features(req("How many integers below 100 are divisible by 3 or 7?")).containsMath).toBe(true);
    expect(features(req("Review it:\n```\n1 a\n2 b\n```\nReturns the average of the scores.")).containsMath).toBe(false);
    expect(features(req("Solve for x: 3x + 7 = 22")).containsMath).toBe(true);
  });

  it("needs a code object near the generation verb", () => {
    expect(features(req("Write your answers to a new file `answers.json`. List the functions exported from src/util/.")).codeGenerationIntent).toBe(false);
    expect(features(req("Implement the unfinished functions in src/stats.mjs")).codeGenerationIntent).toBe(true);
    expect(features(req("Add a `--json` option to the CLI in src/cli.mjs")).codeGenerationIntent).toBe(true);
    expect(features(req("Create src/validate.mjs exporting isEmail")).codeGenerationIntent).toBe(true);
    expect(features(req("Refactor the duplicated helpers into one place")).codeGenerationIntent).toBe(true);
    expect(features(req("Write a thorough test suite for parseRange")).codeGenerationIntent).toBe(true);
  });

  it("a review that mentions a bug is a review unless it asks for a fix", () => {
    expect(classify(req(`Review this function. Exactly one line contains a bug. Explain the bug briefly.\n${BUGGY}`)).primaryCategory).toBe("code_review");
    expect(classify(req(`Review this function and fix the bug.\n${BUGGY}`)).primaryCategory).toBe("code_debugging");
  });

  it("a strict output contract makes extraction structured output", () => {
    expect(classify(req("Extract the contractor's details. Return only a JSON object with exactly these keys: name, age.")).primaryCategory).toBe("structured_output");
    expect(classify(req("Extract all email addresses from the following text: a@b.com or c@d.org")).primaryCategory).toBe("data_extraction");
  });

  it("agent work that explores a codebase and reports is tool orchestration, agent coding is not", () => {
    expect(classify(agent("Analyse the import graph of the modules in src/ and write deps.json. Do not modify the source files.")).primaryCategory).toBe("tool_orchestration");
    expect(classify(agent("Explore this repository and answer the following questions in answers.json.")).primaryCategory).toBe("tool_orchestration");
    expect(classify(agent("Implement the unfinished functions in src/stats.mjs so the tests pass.")).primaryCategory).toBe("code_generation");
    expect(classify(agent("The loader in src/ is failing its tests. Find and fix the bugs.")).primaryCategory).toBe("code_debugging");
  });

  it("takes intent from the instruction, not from a large pasted block", () => {
    const log = Array.from({ length: 80 }, (_, i) => `ts=${i} level=ERROR service=billing msg="request failed: crash in handler"`).join("\n");
    const f = features(req(`Below is an application log.\n<log>\n${log}\n</log>\nHow many lines have level=ERROR AND service=billing?`));
    expect(f.debuggingInstructions).toBe(false);
    // A short block (code under review) is still part of the request.
    expect(features(req(`<code>if (!e.score) continue;</code> Review it: is there a bug?`)).codeReviewIntent).toBe(true);
  });

  it("an answer-format instruction after 'then' is not another subtask", () => {
    expect(features(req("What is the chemical symbol for gold? Think it through, then end your reply with a final line `ANSWER: <symbol>`.")).subtaskCount).toBe(1);
    expect(features(req("Implement the parser, then add tests for it.")).subtaskCount).toBe(2);
  });

  it("does not add up signals that describe the same task kind", () => {
    const c = complexity(req(`Review this function. Exactly one line contains a bug. Explain why.\n${BUGGY}`));
    expect(c.level).toBe("medium");
    expect(c.reasons.filter((r) => r.includes("strongest task-kind signal"))).toHaveLength(1);
  });

  it("counts the agent environment (tools, files, code) once", () => {
    const c = complexity(agent("Implement the unfinished functions in src/stats.mjs so the tests pass."));
    expect(c.level).toBe("medium");
    expect(c.reasons.some((r) => r.includes("strongest working-context signal"))).toBe(true);
    expect(c.reasons.some((r) => /tools available \(\+/.test(r))).toBe(false);
  });

  it("still separates a trivial question from a large multi-part engineering task", () => {
    expect(complexity(req("What is the capital of France?")).level).toBe("low");
    const big = complexity(
      req(
        "Implement a distributed, fault-tolerant job scheduler service with retries and backoff:\n1. leader election\n2. persistence in sql\n3. a cli\n4. metrics\n5. end-to-end tests",
      ),
    );
    expect(["high", "very_high"]).toContain(big.level);
  });
});
