import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolDefinition } from "../../../src/core/inference/inference.types.js";
import { classifyTask } from "../../../src/core/routing/classification/task-classifier.js";
import { estimateComplexity } from "../../../src/core/routing/complexity/complexity-estimator.js";
import { extractFeatures } from "../../../src/core/routing/features/feature-extractor.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { RoutingRequest } from "../../../src/core/routing/routing.types.js";

const cfg = parseRoutingConfig({});

// An OpenCode-sized harness: a long system prompt and a dozen tool schemas, about 17K tokens.
const HARNESS_SYSTEM = "You are opencode, an interactive CLI agent for software engineering tasks. Follow the rules below. ".repeat(450);
const HARNESS_TOOLS: ToolDefinition[] = ["bash", "read", "write", "edit", "glob", "grep", "list", "task", "todowrite", "todoread", "webfetch", "patch"].map((name) => ({
  type: "function",
  function: {
    name,
    description: `Use the ${name} tool to operate on the workspace. Detailed usage notes follow. `.repeat(25),
    parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
  },
}));

function analyse(messages: ChatMessage[], tools?: ToolDefinition[]) {
  const req: RoutingRequest = { requestId: "r", messages, stream: true, constraints: {}, ...(tools ? { tools } : {}) };
  const f = extractFeatures(req, cfg.features);
  return { f, category: classifyTask(f).primaryCategory, complexity: estimateComplexity(f, cfg.complexity) };
}
const alone = (q: string) => analyse([{ role: "user", content: q }]);
const inAgent = (q: string, history: ChatMessage[] = []) => analyse([{ role: "system", content: HARNESS_SYSTEM }, { role: "user", content: q }, ...history], HARNESS_TOOLS);

describe("the agent harness does not drown intent (R-42)", () => {
  it("the harness is about 17K tokens of input, but not conversation", () => {
    const { f } = inAgent("hi?");
    expect(f.estimatedInputTokens.value).toBeGreaterThan(16_000);
    expect(f.conversationTokens).toBeLessThan(50);
  });

  it("a one-word question is simple_qa / low inside the agent, as on its own", () => {
    const q = "What is the capital of Australia? Answer in one word";
    expect(alone(q)).toMatchObject({ category: "simple_qa", complexity: { level: "low" } });
    const a = inAgent(q);
    expect(a.f.longContext).toBe(false);
    expect(a).toMatchObject({ category: "simple_qa", complexity: { level: "low" } });
  });

  it("'Explain src/lru.py in three bullets' is not long_context and not high inside the agent", () => {
    const a = inAgent("Explain src/lru.py in three bullets");
    expect(a.category).not.toBe("long_context");
    expect(a.category).not.toBe("simple_qa");
    expect(["low", "medium"]).toContain(a.complexity.level);
    expect(a.complexity.reasons.join(" ")).not.toContain("estimated tokens");
  });

  it("coding categories survive", () => {
    expect(inAgent("Implement the parse function in src/duration.ts and add tests").category).toBe("code_generation");
    expect(inAgent("The tests in test/ fail. Find the bugs in src/ and fix them.").category).toBe("code_debugging");
  });

  it("a question after the agent has started working is no longer simple_qa", () => {
    const history: ChatMessage[] = [
      { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", toolCallId: "c1", content: "file contents" },
    ];
    expect(inAgent("What is the capital of Australia? Answer in one word", history).category).not.toBe("simple_qa");
  });

  it("keeps long_context for long user content and long tool output", () => {
    const longText = "2026-12-10 12:00:00 INFO request served in 12 ms by worker 3\n".repeat(1_200);
    expect(inAgent(`Summarise these logs:\n${longText}`).f.longContext).toBe(true);
    const toolOutput: ChatMessage[] = [
      { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", toolCallId: "c1", content: longText },
    ];
    const a = inAgent("Read the log and explain the failures", toolOutput);
    expect(a.f.longContext).toBe(true);
    expect(a.complexity.reasons.join(" ")).toContain("conversation >");
  });

  it("without tools, a long system message is content (a document to work on) and still counts", () => {
    const doc = "Clause 4.2: the supplier shall deliver within thirty days of the order date. ".repeat(1_000);
    const a = analyse([{ role: "system", content: `Answer from this contract:\n${doc}` }, { role: "user", content: "When must the supplier deliver?" }]);
    expect(a.f.conversationTokens).toBe(a.f.estimatedInputTokens.value);
    expect(a.f.longContext).toBe(true);
  });
});
