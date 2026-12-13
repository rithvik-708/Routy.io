import { describe, expect, it } from "vitest";
import { parseRoutingConfig, type TaskPhase } from "../../../src/core/routing/routing.config.js";
import { persistentPhaseChange } from "../../../src/core/routing/session/session-affinity.js";

// R-51: the phase label changed on 70% of agent turns and every confident change halved the
// switching margin, so the hysteresis was half as strong as designed most of the time.

const sw = parseRoutingConfig({}).session.switching;
const legacy = parseRoutingConfig({ session: { switching: { phaseChangeMinTurns: 1, ignoreAgentLoopPhaseChanges: false } } }).session.switching;
const at = (history: TaskPhase[], phase: TaskPhase, confidence = 0.7, s = sw) => persistentPhaseChange({ phase, confidence }, { previousPhase: history.at(-1) ?? null, recentPhases: history }, s);

describe("persistentPhaseChange (R-51)", () => {
  it("a change counts once the new phase has held for two turns, on that turn only", () => {
    expect(at(["planning"], "implementation")).toBeNull(); // first turn of the new phase
    expect(at(["planning", "implementation"], "implementation")).toEqual({ from: "planning", to: "implementation" });
    expect(at(["planning", "implementation", "implementation"], "implementation")).toBeNull(); // already counted
  });

  it("moves inside the agent loop never count; moves in and out of it do", () => {
    expect(at(["implementation", "testing"], "testing")).toBeNull();
    expect(at(["code_analysis", "debugging"], "debugging")).toBeNull();
    expect(at(["testing", "completion"], "completion")).toEqual({ from: "testing", to: "completion" });
    expect(at(["implementation", "review"], "review")).toEqual({ from: "implementation", to: "review" });
  });

  it("needs a known, confident phase", () => {
    expect(at(["planning", "implementation"], "implementation", 0.3)).toBeNull();
    expect(at(["planning", "unknown" as TaskPhase], "unknown")).toBeNull();
    expect(persistentPhaseChange(undefined, { previousPhase: "planning", recentPhases: [] }, sw)).toBeNull();
  });

  it("phaseChangeMinTurns 1 and ignoreAgentLoopPhaseChanges false restore the earlier rule", () => {
    expect(at(["implementation"], "debugging", 0.7, legacy)).toEqual({ from: "implementation", to: "debugging" });
  });

  it("works from previousPhase alone for a context without the phase list", () => {
    expect(persistentPhaseChange({ phase: "debugging", confidence: 0.7 }, { previousPhase: "implementation" }, legacy)).toEqual({ from: "implementation", to: "debugging" });
    expect(persistentPhaseChange({ phase: "implementation", confidence: 0.7 }, { previousPhase: "implementation" }, sw)).toBeNull();
  });

  it("in a session whose phase label changes on 70% of turns, fewer than 20% of decisions reduce the margin", () => {
    // A flickering agent loop in report B's shape: reading, editing, testing, fixing, and the
    // occasional todo update (planning), with a real start (planning) and end (completion).
    const loop: TaskPhase[] = ["code_analysis", "implementation", "testing", "debugging", "implementation", "planning", "implementation", "testing", "code_analysis", "implementation"];
    const phases: TaskPhase[] = ["planning", "planning", "repository_exploration", "repository_exploration"];
    for (let i = 0; i < 11; i++) phases.push(...loop);
    phases.push("testing", "completion", "completion");
    let changes = 0;
    let reduced = 0;
    for (let i = 1; i < phases.length; i++) {
      if (phases[i] !== phases[i - 1]) changes++;
      if (at(phases.slice(0, i), phases[i]!)) reduced++;
    }
    const decisions = phases.length - 1;
    expect(changes / decisions).toBeGreaterThan(0.7);
    expect(reduced / decisions).toBeLessThan(0.2);
    expect(phases.slice(1).filter((p, i) => at(phases.slice(0, i + 1), p, 0.7, legacy)).length / decisions).toBeGreaterThan(0.7);
  });
});
