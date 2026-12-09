import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { writtenPath, type AgentTurn } from "../../../benchmarks/lib/agent.js";
import { evaluateAgentWorkspace } from "../../../benchmarks/lib/evaluate.js";
import { phaseBoundaries, phaseOutcomes, phaseSummary } from "../../../benchmarks/lib/phases.js";
import { minDiscordantForSignificance, pairsForPower, signTestPower } from "../../../benchmarks/lib/power.js";
import { renderSessionReport, signTestP } from "../../../benchmarks/lib/report-v2.js";
import type { RunRecord } from "../../../benchmarks/lib/report.js";
import { createWorkspace } from "../../../benchmarks/lib/sandbox.js";
import { loadManifest, loadTasks, taskSchema, type BenchTask } from "../../../benchmarks/lib/tasks.js";

// Issue #13 (E-13): tasks where the best model changes partway through a session.

const tasks = loadTasks("v3");
const filesUnder = (dir: string): string[] => {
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
};
async function evalWith(task: BenchTask, phaseOverlays: string[]) {
  const ws = createWorkspace(join(task.dir, "workspace"));
  try {
    for (const p of phaseOverlays) cpSync(join(task.dir, "reference", p), ws.dir, { recursive: true });
    return await evaluateAgentWorkspace(task, ws.dir);
  } finally {
    ws.dispose();
  }
}
const phasePassed = (task: BenchTask, parts: { status: string }[] | undefined, i: number) => task.phases![i]!.evaluators.every((k) => parts?.[k]?.status === "passed");

describe("benchmark dataset v3", () => {
  it("is a separate dataset of 8 two-phase agent tasks, 4 dev and 4 holdout, both orders in each split", () => {
    expect(loadManifest("v3").version).toBe("v3");
    expect(tasks).toHaveLength(8);
    for (const split of ["dev", "holdout"] as const) {
      const s = tasks.filter((t) => t.split === split);
      expect(s).toHaveLength(4);
      const orders = s.map((t) => t.phases!.map((p) => p.demands).join(">"));
      expect(orders.filter((o) => o === "mechanical>reasoning")).toHaveLength(2);
      expect(orders.filter((o) => o === "reasoning>mechanical")).toHaveLength(2);
    }
    for (const t of tasks) {
      expect(t.kind, t.id).toBe("agent");
      expect(t.taskType, t.id).toBe("two_phase");
      expect(t.phases, t.id).toHaveLength(2);
      expect(t.evaluator.type, t.id).toBe("all");
      expect(t.phases![0]!.doneWhenWritten?.length, t.id).toBeGreaterThan(0);
    }
  });

  it("keeps task ids disjoint from v1 and v2", () => {
    const older = new Set([...loadTasks("v1"), ...loadTasks("v2")].map((t) => t.id));
    for (const t of tasks) expect(older.has(t.id), t.id).toBe(false);
  });

  it("never ships hidden tests or references inside the agent workspace, and every hidden test exists", () => {
    for (const t of tasks) {
      const ws = filesUnder(join(t.dir, "workspace"));
      for (const f of filesUnder(join(t.dir, "hidden"))) expect(ws, `${t.id}: ${f}`).not.toContain(f);
      expect(ws.some((f) => f.includes("hidden") || f.startsWith("reference")), t.id).toBe(false);
      if (t.evaluator.type !== "all") continue;
      for (const ev of t.evaluator.evaluators) if (ev.type === "agent_tests") for (const h of ev.hiddenTests ?? []) expect(existsSync(join(t.dir, "hidden", h)), `${t.id}: ${h}`).toBe(true);
    }
  });

  it("does not leak expected JSON answers into prompts", () => {
    for (const t of tasks) {
      if (t.evaluator.type !== "all") continue;
      for (const ev of t.evaluator.evaluators) if (ev.type === "agent_file_json") expect(t.renderedPrompt.includes(JSON.stringify(ev.expected)), t.id).toBe(false);
    }
  });

  it("each phase has a reference overlay, and phase ids match the reference directories", () => {
    for (const t of tasks) expect(readdirSync(join(t.dir, "reference")).sort(), t.id).toEqual(t.phases!.map((p) => p.id).sort());
  });

  it("is reproduced byte for byte by its generator", () => {
    const dir = mkdtempSync(join(tmpdir(), "routy-v3-gen-"));
    try {
      execFileSync(process.execPath, ["benchmarks/tasks/generate-v3.mjs", join(dir, "v3")], { stdio: "ignore" });
      const committed = join("benchmarks", "tasks", "v3");
      const files = filesUnder(committed).sort();
      expect(filesUnder(join(dir, "v3")).sort()).toEqual(files);
      for (const f of files) expect(readFileSync(join(dir, "v3", f), "utf8"), f).toBe(readFileSync(join(committed, f), "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v3 evaluator self-test: phases are scored separately (2x, flakiness check)", { timeout: 240_000 }, () => {
  for (const task of tasks) {
    it(task.id, async () => {
      const [a, b] = task.phases!.map((p) => p.id);
      const pristine = await evalWith(task, []);
      expect(pristine.status).not.toBe("passed");
      expect(phasePassed(task, pristine.parts, 0), "pristine phase 1").toBe(false);
      expect(phasePassed(task, pristine.parts, 1), "pristine phase 2").toBe(false);
      const first = await evalWith(task, [a!]);
      expect(phasePassed(task, first.parts, 0), `phase 1 reference: ${first.detail}`).toBe(true);
      expect(phasePassed(task, first.parts, 1), "phase 1 reference must not pass phase 2").toBe(false);
      expect(first.status).not.toBe("passed");
      // Each phase is scored on its own: phase 2's reference alone passes phase 2 without phase 1.
      const second = await evalWith(task, [b!]);
      expect(phasePassed(task, second.parts, 1), `phase 2 reference alone: ${second.detail}`).toBe(true);
      expect(phasePassed(task, second.parts, 0), "phase 2 reference must not pass phase 1").toBe(false);
      for (let i = 0; i < 2; i++) {
        const all = await evalWith(task, [a!, b!]);
        expect(all.status, `${all.detail}\n${all.testOutput ?? ""}`).toBe("passed");
      }
    });
  }
});

describe("task schema: phases", () => {
  const base = JSON.parse(readFileSync(join(tasks[0]!.dir, "task.json"), "utf8"));
  const bad = (patch: object) => taskSchema.safeParse({ ...base, ...patch }).success;
  it("accepts the committed tasks and rejects inconsistent phase definitions", () => {
    expect(bad({})).toBe(true);
    expect(bad({ phases: undefined })).toBe(false); // two_phase without phases
    expect(bad({ taskType: "bug_fix" })).toBe(false); // phases without two_phase
    expect(bad({ phases: [base.phases[0], { ...base.phases[1], evaluators: [0] }] })).toBe(false); // evaluator used twice, one unused
    expect(bad({ phases: [base.phases[0], { ...base.phases[1], evaluators: [7] }] })).toBe(false); // no such evaluator
    expect(bad({ phases: [{ ...base.phases[0], doneWhenWritten: undefined }, base.phases[1]] })).toBe(false); // first phase needs an end marker
    expect(bad({ phases: [base.phases[0], { ...base.phases[1], id: base.phases[0].id }] })).toBe(false); // duplicate ids
  });
});

describe("phase attribution", () => {
  const task = { phases: [
    { id: "a", demands: "mechanical" as const, taskType: "repository_exploration" as const, description: "x", evaluators: [0], doneWhenWritten: ["out.json", "README.md"] },
    { id: "b", demands: "reasoning" as const, taskType: "feature_implementation" as const, description: "y", evaluators: [1] },
  ] };
  const turn = (model: string, writes: string[] = [], latencyMs = 1000, toolMs = 100): Pick<AgentTurn, "writes" | "executedModel" | "latencyMs" | "toolMs"> => ({ executedModel: model, writes, latencyMs, toolMs });

  it("writtenPath: only successful writes and edits, normalised", () => {
    const call = (name: string, args: unknown) => ({ id: "c", type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
    expect(writtenPath(call("write_file", { path: "./out.json" }), "wrote 3 chars to ./out.json")).toBe("out.json");
    expect(writtenPath(call("edit_file", { path: "src\\a.mjs" }), "replaced 1 occurrence in src/a.mjs (9 chars now)")).toBe("src/a.mjs");
    expect(writtenPath(call("write_file", { path: "x" }), "error: content too large")).toBeNull();
    expect(writtenPath(call("read_file", { path: "x" }), "wrote")).toBeNull();
    expect(writtenPath({ id: "c", type: "function", function: { name: "write_file", arguments: "{bad" } }, "wrote 1")).toBeNull();
    // Other spellings the sandbox resolves to the same file.
    expect(writtenPath(call("write_file", { path: "locales/./fr.json" }), "wrote 2 chars")).toBe("locales/fr.json");
    expect(writtenPath(call("write_file", { path: "src//query.mjs" }), "wrote 2 chars")).toBe("src/query.mjs");
    expect(writtenPath(call("edit_file", { path: "src/x/../query.mjs" }), "replaced 1 occurrence")).toBe("src/query.mjs");
  });

  it("a phase ends at the turn by which all its files are written", () => {
    expect(phaseBoundaries(task, [turn("m", ["README.md"]), turn("m"), turn("m", ["./out.json"]), turn("m")])).toEqual([3]);
    expect(phaseBoundaries(task, [turn("m", ["out.json"]), turn("m")])).toEqual([null]);
  });

  it("a phase whose file already exists (a stub) ends at its last write before the next phase's first write", () => {
    const stub = { phases: [{ ...task.phases[0]!, doneWhenWritten: ["src/diff.mjs"] }, task.phases[1]!] };
    // Edit the stub on turn 1, keep fixing it on turns 3-4, then move on to another file on turn 6.
    const turns = [turn("m", ["src/diff.mjs"]), turn("m"), turn("m", ["src/diff.mjs"]), turn("m", ["src/diff.mjs"]), turn("m"), turn("m", ["src/jobs.mjs"])];
    expect(phaseBoundaries(stub, turns)).toEqual([4]);
    // A turn that writes both ends the phase on that turn.
    expect(phaseBoundaries(stub, [turn("m", ["src/diff.mjs"]), turn("m", ["src/diff.mjs", "src/jobs.mjs"])])).toEqual([2]);
    // Never moving on: the phase ends at its last write.
    expect(phaseBoundaries(stub, [turn("m", ["src/diff.mjs"]), turn("m", ["src/diff.mjs"]), turn("m")])).toEqual([2]);
    // Another file written before the phase's own files are all there does not end it.
    expect(phaseBoundaries(task, [turn("m", ["notes.md"]), turn("m", ["out.json", "README.md"]), turn("m", ["src/b.mjs"])])).toEqual([2]);
  });

  it("splits turns, models, time and status by phase, and finds a switch at the boundary", () => {
    const turns = [turn("laguna", ["out.json"]), turn("laguna", ["README.md"]), turn("minimax"), turn("minimax"), turn("laguna")];
    const r = phaseOutcomes(task, turns, { parts: [{ status: "passed", detail: "" }, { status: "failed", detail: "" }] })!;
    expect(r.phases).toEqual([
      { id: "a", demands: "mechanical", status: "passed", firstTurn: 1, lastTurn: 2, turns: 2, modelTurns: { laguna: 2 }, wallMs: 2200 },
      { id: "b", demands: "reasoning", status: "failed", firstTurn: 3, lastTurn: 5, turns: 3, modelTurns: { minimax: 2, laguna: 1 }, wallMs: 3300 },
    ]);
    expect(r.phaseSwitch).toEqual({ boundaries: [2], switchedAtBoundary: [true], switchesElsewhere: 1 });
  });

  it("a phase that never finishes leaves the next phase with no turns; no evaluation means unscored", () => {
    const r = phaseOutcomes(task, [turn("m", ["out.json"]), turn("m")], null)!;
    expect(r.phases.map((p) => [p.id, p.turns, p.status])).toEqual([["a", 2, "unscored"], ["b", 0, "unscored"]]);
    expect(r.phaseSwitch).toEqual({ boundaries: [null], switchedAtBoundary: [false], switchesElsewhere: 0 });
    expect(phaseOutcomes({}, [turn("m")], null)).toBeNull();
  });

  it("summarises sessions per strategy, and the report shows a Two-phase sessions table", () => {
    const mk = (status: RunRecord["status"], modelsA: Record<string, number>, modelsB: Record<string, number>, switched: boolean, aPass: boolean, bPass: boolean): RunRecord => ({
      strategy: "S", taskId: "t", split: "dev", category: "code_generation", routedCategory: null, routedComplexity: null, run: 1, status, detail: "",
      modelPerTurn: [], decisionIds: [], requestIds: [], turns: 4, toolCalls: 0, retries: 0, ttftMs: 1, latencyMs: 1,
      inputTokens: 1, outputTokens: 1, reasoningTokens: null, costUsd: null, costKnown: false, finishReason: "stop", startedAt: "",
      phases: [
        { id: "a", demands: "mechanical", status: aPass ? "passed" : "failed", firstTurn: 1, lastTurn: 2, turns: 2, modelTurns: modelsA, wallMs: 10_000 },
        { id: "b", demands: "reasoning", status: bPass ? "passed" : "failed", firstTurn: 3, lastTurn: 4, turns: 2, modelTurns: modelsB, wallMs: 30_000 },
      ],
      phaseSwitch: { boundaries: [2], switchedAtBoundary: [switched], switchesElsewhere: 0 },
    });
    const recs = [mk("passed", { "nim-laguna-xs": 2 }, { "nim-minimax-m3.1-flash": 2 }, true, true, true), mk("failed", { "nim-laguna-xs": 2 }, { "nim-laguna-xs": 2 }, false, true, false)];
    const s = phaseSummary(recs)!;
    expect(s).toMatchObject({ sessions: 2, mechanicalPassed: 2, reasoningPassed: 1, bothPassed: 1, firstPhaseEnded: 2, boundarySessions: 2, switchedAtBoundary: 1, mechanicalWallMedianMs: 10_000 });
    expect(s.reasoningModels).toEqual({ "nim-minimax-m3.1-flash": 0.5, "nim-laguna-xs": 0.5 });
    const md = renderSessionReport(recs, ["S"], []);
    expect(md).toContain("### Two-phase sessions (v3)");
    expect(md).toContain("| `S` | 2 | 2/2 | 1/2 | 1/2 | 2/2 | 10.0 s / 30.0 s | laguna-xs 100.0% | minimax-m3.1-flash 50.0%, laguna-xs 50.0% | 1/2 | 0 |");
    expect(phaseSummary([{ turns: 1 }])).toBeNull();
  });
});

describe("power of the paired sign test", () => {
  it("needs 6 one-sided discordant pairs for p <= 0.05", () => {
    expect(minDiscordantForSignificance()).toBe(6);
    expect(signTestP(6, 0)).toBeCloseTo(0.03125);
    expect(signTestP(5, 0)).toBeCloseTo(0.0625);
  });

  it("matches a brute-force computation on a small case", () => {
    // N = 7 pairs, d = 0.5, w = 0.8: enumerate every outcome of every pair.
    let brute = 0;
    const outcomes = [{ p: 0.5, kind: "same" }, { p: 0.5 * 0.8, kind: "win" }, { p: 0.5 * 0.2, kind: "loss" }];
    const walk = (i: number, prob: number, w: number, l: number) => {
      if (i === 7) {
        const p = signTestP(w, l);
        if (p !== null && p <= 0.05) brute += prob;
        return;
      }
      for (const o of outcomes) walk(i + 1, prob * o.p, w + (o.kind === "win" ? 1 : 0), l + (o.kind === "loss" ? 1 : 0));
    };
    walk(0, 1, 0, 0);
    expect(signTestPower(7, 0.5, 0.8)).toBeCloseTo(brute, 10);
  });

  it("is monotone in sample size and effect, ~alpha or less at no effect, and finds N for 80% power", () => {
    expect(signTestPower(48, 0.4, 0.8)).toBeGreaterThan(signTestPower(24, 0.4, 0.8));
    expect(signTestPower(48, 0.4, 0.9)).toBeGreaterThan(signTestPower(48, 0.4, 0.8));
    expect(signTestPower(200, 0.5, 0.5)).toBeLessThanOrEqual(0.05);
    const n = pairsForPower(0.4, 0.8)!;
    expect(signTestPower(n, 0.4, 0.8)).toBeGreaterThanOrEqual(0.8);
    expect(signTestPower(n - 1, 0.4, 0.8)).toBeLessThan(0.8);
    expect(n).toBe(58); // the value in docs/EXPERIMENT_V3.md
  });
});
