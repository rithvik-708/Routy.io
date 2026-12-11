import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolDefinition } from "../../../src/core/inference/inference.types.js";
import { estimateComplexity } from "../../../src/core/routing/complexity/complexity-estimator.js";
import { extractFeatures } from "../../../src/core/routing/features/feature-extractor.js";
import { analyzeTaskText } from "../../../src/core/routing/features/message-analyzer.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { AnalyzedRoutingRequest, RankedCandidate } from "../../../src/core/routing/routing.types.js";
import { applySessionAffinity } from "../../../src/core/routing/session/session-affinity.js";
import type { SessionRoutingContext } from "../../../src/core/routing/session/session-context.js";
import { makeEngine } from "./helpers.js";

// R-50: the session anchor followed the prompt's wording. Short prompts that point at a spec got
// the small model, requirement bullets counted as subtasks, and turn 2's prior tool calls (+0.5)
// crossed into high on every agent task.

const cfg = parseRoutingConfig({});
const TOOLS: ToolDefinition[] = ["read", "write", "edit", "bash"].map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } }));
const FIELD = "experiments/opencode-auto-routing/tasks";
const prompt = (task: string) => readFileSync(`${FIELD}/${task}/prompt.txt`, "utf8");
/** Turn 1 (the prompt) and turn 2 (the agent has read `file` with a read tool). */
const turns = (task: string, file: string): [ChatMessage[], ChatMessage[]] => {
  const t1: ChatMessage[] = [{ role: "user", content: prompt(task) }];
  return [
    t1,
    [
      ...t1,
      { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: `/work/${file}` }) } }] },
      { role: "tool", toolCallId: "c1", content: readFileSync(`${FIELD}/${task}/workspace/${file}`, "utf8") },
    ],
  ];
};
const complexity = (messages: ChatMessage[]) =>
  estimateComplexity(extractFeatures({ requestId: "r", stream: true, constraints: {}, messages, tools: TOOLS }, cfg.features), cfg.complexity);

describe("complexity follows the task, not the prompt's wording (R-50)", () => {
  it("requirement bullets are not subtasks; work items are", () => {
    const medium = "Implement intersect(a, b) in src/geo.js. Requirements:\n- point is [x, y]\n- Don't mutate the inputs\n- Return null when the segments are parallel\n- Must be O(1)\n- Coordinates are finite numbers";
    expect(analyzeTaskText(medium).subtaskCount).toBe(1);
    expect(complexity([{ role: "user", content: medium }]).level).not.toBe("very_high");
    expect(analyzeTaskText("Steps:\n- [ ] Add a parser\n- [ ] Write tests for it\n- Don't break the CLI").subtaskCount).toBe(2);
  });

  it("'throws a TypeError' is a requirement; 'crashes with TypeError' is a bug report", () => {
    expect(analyzeTaskText("It throws a TypeError when text is not a string.").debuggingInstructions).toBe(false);
    expect(analyzeTaskText("Reject with a `RangeError` for a bad limit.").debuggingInstructions).toBe(false);
    expect(analyzeTaskText("The page crashes with TypeError: x is undefined").debuggingInstructions).toBe(true);
    expect(analyzeTaskText("I get a TypeError on startup").debuggingInstructions).toBe(true);
  });

  it("turn 2 alone (prior tool calls) does not cross into high", () => {
    const [t1, t2] = turns("easy", "src/strings.js");
    expect(complexity(t1).level).toBe("medium");
    expect(complexity(t2)).toMatchObject({ level: "medium", score: complexity(t1).score });
  });

  it("explain dry runs on the field-test tasks: the hard task rises above the others once the agent has read its spec", () => {
    const [e1, e2] = turns("easy", "src/strings.js");
    const [m1, m2] = turns("medium", "README.md");
    const [h1, h2] = turns("hard", "README.md");
    // Turn 1: the prompts alone, none crosses into high.
    for (const t of [e1, m1, h1]) expect(complexity(t).level).toBe("medium");
    // Turn 2: the hard spec (concurrency, retries, backoff) counts; the medium spec has none.
    expect(complexity(h2)).toMatchObject({ level: "high" });
    expect(complexity(h2).reasons.join(" ")).toContain("in the referenced spec the agent read");
    expect(complexity(m2).level).toBe("medium");
    expect(complexity(e2).level).toBe("medium");
    expect(complexity(h2).score).toBeGreaterThan(complexity(m2).score);
  });

  it("only the result of a call that read the referenced document counts", () => {
    const [h1] = turns("hard", "README.md");
    const other: ChatMessage[] = [
      ...h1,
      { role: "assistant", content: null, toolCalls: [{ id: "c9", type: "function", function: { name: "read", arguments: '{"filePath":"/work/NOTES.md"}' } }] },
      { role: "tool", toolCallId: "c9", content: readFileSync(`${FIELD}/hard/workspace/README.md`, "utf8") },
    ];
    expect(complexity(other).level).toBe("medium");
  });
});

describe("the anchor is provisional for the first agent turns (R-50)", () => {
  const session = cfg.session;
  const ctx = (over: Partial<SessionRoutingContext> = {}): SessionRoutingContext => ({
    sessionId: "s",
    affinity: "adaptive",
    requestNumber: 2,
    completedRequests: 1,
    currentModel: "laguna",
    turnsOnCurrentModel: 1,
    turnsSinceSwitch: null,
    consecutiveFailuresCurrent: 0,
    recentLatenciesCurrentMs: [],
    recentLatencyP50Ms: null,
    avgOutputTokens: null,
    outputSamples: 0,
    toolCallRate: 1,
    modelSwitches: 0,
    previousPhase: "planning",
    anchorComplexity: "medium",
    ...over,
  });
  // minimax is ahead by 0.05: within the 0.15 margin, so an anchored session would keep laguna.
  const ranking: RankedCandidate[] = [
    { modelId: "minimax", utility: 1.675 },
    { modelId: "laguna", utility: 1.625 },
  ];
  const input = (c: SessionRoutingContext, level = "high") => ({
    selection: { ranking, reasons: [], effectiveStrategy: "balanced", confidence: 0.5 },
    candidates: ranking.map((r) => ({ modelId: r.modelId, latency: { expectedMs: 1_000 }, quality: { score: 0.8 }, cost: { known: false } })) as never,
    evaluations: ranking.map((r) => ({ modelId: r.modelId, eligible: true, rejectionReasons: [] })),
    request: { tools: TOOLS, constraints: {}, analysis: { complexity: { level } } } as unknown as AnalyzedRoutingRequest,
    ctx: c,
    cfg: session,
    strategy: "balanced",
  });

  it("re-anchors on the strategy's choice when complexity rises, with no dwell or margin", () => {
    const { outcome } = applySessionAffinity(input(ctx()));
    expect(outcome).toMatchObject({ action: "switch", selectedModel: "minimax", reasonCode: "provisional_anchor", commit: true });
    expect(outcome.explanation).toContain("complexity rose medium -> high");
  });

  it("not after the provisional turns, not after a switch, not when complexity did not rise, and not when disabled", () => {
    const retained = (c: SessionRoutingContext, level = "high", s = session) => applySessionAffinity({ ...input(c, level), cfg: s }).outcome.reasonCode;
    expect(retained(ctx({ turnsOnCurrentModel: 4 }))).toBe("retain_hysteresis");
    expect(retained(ctx({ turnsSinceSwitch: 1, turnsOnCurrentModel: 1 }))).not.toBe("provisional_anchor");
    expect(retained(ctx(), "medium")).toBe("retain_hysteresis");
    expect(retained(ctx({ anchorComplexity: "high" }), "medium")).toBe("retain_hysteresis");
    expect(retained(ctx(), "high", parseRoutingConfig({ session: { switching: { provisionalAnchorTurns: 0 } } }).session)).not.toBe("provisional_anchor");
  });

  it("end to end: the hard task anchors on the small model, then moves to the strong one once the agent has read the spec", async () => {
    const model = (id: string) => ({ id, providerId: "p1", providerModelId: id, capabilities: { streaming: true, toolCalling: true, jsonMode: false } });
    const { engine } = makeEngine({ models: [model("laguna"), model("minimax")], config: { models: { laguna: { tier: "medium", fallbackLatencyMs: 2_000 }, minimax: { tier: "large", fallbackLatencyMs: 9_000 } } } });
    const [h1, h2] = turns("hard", "README.md");
    const decide = (messages: ChatMessage[], session: SessionRoutingContext) =>
      engine.decide({ requestId: "r", stream: true, constraints: {}, messages, tools: TOOLS, session }, { mode: "intelligent", strategy: "balanced", decisionId: "d" });
    const first = await decide(h1, ctx({ currentModel: null, anchorComplexity: null, requestNumber: 1, completedRequests: 0, turnsOnCurrentModel: 0 }));
    expect(first).toMatchObject({ selectedModel: "laguna", complexity: "medium" });
    expect(first.session).toMatchObject({ action: "initial" });
    const second = await decide(h2, ctx());
    expect(second).toMatchObject({ selectedModel: "minimax", complexity: "high" });
    expect(second.session).toMatchObject({ action: "switch", reasonCode: "provisional_anchor" });
  });
});
