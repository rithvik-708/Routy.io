import { describe, expect, it } from "vitest";
import type { SessionRoutingContext } from "../../../src/core/routing/session/session-context.js";
import { makeEngine, req, TOOLS } from "./helpers.js";

// R-52: how the session's task shapes the analysis of a request in the session.

const ctx = (task: SessionRoutingContext["task"], over: Partial<SessionRoutingContext> = {}): SessionRoutingContext => ({
  sessionId: "s",
  affinity: "adaptive",
  requestNumber: 10,
  completedRequests: 9,
  currentModel: "small",
  turnsOnCurrentModel: 9,
  turnsSinceSwitch: null,
  consecutiveFailuresCurrent: 0,
  recentLatenciesCurrentMs: [],
  recentLatencyP50Ms: null,
  avgOutputTokens: null,
  outputSamples: 0,
  toolCallRate: 1,
  modelSwitches: 0,
  previousPhase: "implementation",
  anchorComplexity: "high",
  task,
  ...over,
});
const task = (over: Partial<NonNullable<SessionRoutingContext["task"]>> = {}) => ({
  category: "code_generation" as const,
  peakComplexity: { level: "very_high" as const, score: 6 },
  compacted: false,
  peakInputTokens: 111_622,
  summarizedSincePeak: true,
  ...over,
});
const SUMMARY = "Summary so far: the scheduler exists. Use the tools to proceed.";

describe("the session's task in the analysis (R-52)", () => {
  const { engine } = makeEngine();
  const analyze = (session: SessionRoutingContext, tools = true) => engine.analyze(req(SUMMARY, { ...(tools ? { tools: TOOLS } : {}), session })).analysis;

  it("an agent turn after a compaction keeps the session's category and peak complexity", () => {
    const a = analyze(ctx(task()));
    expect(a.classification.primaryCategory).toBe("code_generation");
    expect(a.complexity).toMatchObject({ level: "very_high", score: 6 });
    expect(a.sessionTask).toMatchObject({ qualityCategory: "code_generation", compactionDetected: true, compacted: true });
    expect(a.sessionTask!.keptCategoryFrom).not.toBe("code_generation");
  });

  it("a small input is no compaction without a summarization turn after the peak; the peak complexity is kept anyway", () => {
    const a = analyze(ctx(task({ summarizedSincePeak: false })));
    expect(a.sessionTask).toMatchObject({ compactionDetected: false, compacted: false });
    expect(a.sessionTask!.keptCategoryFrom).toBeUndefined();
    expect(a.complexity.level).toBe("very_high");
  });

  it("a session compacted earlier keeps its category on later turns", () => {
    const a = analyze(ctx(task({ compacted: true, summarizedSincePeak: false, peakInputTokens: 30_000 })));
    expect(a.sessionTask).toMatchObject({ compactionDetected: false, compacted: true });
    expect(a.classification.primaryCategory).toBe("code_generation");
  });

  it("a side request (no tools) keeps its own category and complexity, but the session's quality category", () => {
    const a = analyze(ctx(task()), false);
    expect(a.classification.primaryCategory).not.toBe("code_generation");
    expect(a.complexity.level).not.toBe("very_high");
    expect(a.sessionTask).toMatchObject({ qualityCategory: "code_generation", compactionDetected: false });
  });

  it("nothing changes with affinity disabled or outside a session", () => {
    expect(analyze(ctx(task(), { affinity: "disabled" })).sessionTask).toBeUndefined();
    expect(engine.analyze(req(SUMMARY, { tools: TOOLS })).analysis.sessionTask).toBeUndefined();
  });
});
