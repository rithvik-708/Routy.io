import { posix } from "node:path";
import type { AgentTurn } from "./agent.js";
import type { EvalResult } from "./evaluate.js";
import type { BenchTask } from "./tasks.js";

/**
 * Per-phase results of a v3 two-phase session (issue #13): which turns belong to each phase, which
 * models served them, how long they took, whether each phase passed, and whether the model changed
 * where the phase changed. This is what can show a session-affinity effect: the best model differs
 * between the phases by design.
 *
 * A phase ends at its last write to its `doneWhenWritten` files (the files the phase produces)
 * before the session first writes any other file once all of them exist: a stub that the first
 * edit "completes" does not end a phase the model is still fixing. The last phase runs to the end
 * of the session. If a phase never produces all its files, it runs to the end and the later
 * phases have no turns.
 */
export interface PhaseOutcome {
  id: string;
  demands: "mechanical" | "reasoning";
  /** passed / failed from the phase's evaluators; "unscored" when the session was not evaluated (error). */
  status: "passed" | "failed" | "unscored";
  /** 1-based turn range, or null when the phase got no turns. */
  firstTurn: number | null;
  lastTurn: number | null;
  turns: number;
  /** Turns served by each executed model. */
  modelTurns: Record<string, number>;
  /** Model time plus tool time of the phase's turns. */
  wallMs: number;
}

export interface PhaseSwitch {
  /** Turn on which each phase but the last ended (null: never ended). */
  boundaries: Array<number | null>;
  /** For each boundary: did the executed model change between that turn and the next? */
  switchedAtBoundary: boolean[];
  /** Model changes between consecutive turns anywhere else in the session. */
  switchesElsewhere: number;
}

/** A workspace path as the sandbox resolves it: forward slashes, "." and ".." and repeated "/" folded. */
export const normPath = (p: string) => posix.normalize(p.replace(/\\/g, "/")).replace(/^(\.\/)+/, "");
const norm = normPath;

/** The turn (1-based) on which each phase but the last ended, or null. */
export function phaseBoundaries(task: Pick<BenchTask, "phases">, turns: Pick<AgentTurn, "writes">[]): Array<number | null> {
  const phases = task.phases ?? [];
  const out: Array<number | null> = [];
  let from = 0;
  for (const phase of phases.slice(0, -1)) {
    const own = new Set((phase.doneWhenWritten ?? []).map(norm));
    const need = new Set(own);
    let lastOwn: number | null = null;
    let end: number | null = null;
    for (let i = from; i < turns.length; i++) {
      const writes = (turns[i]!.writes ?? []).map(norm);
      const mine = writes.filter((w) => own.has(w));
      // All the phase's files exist and the session now writes another file: the next phase began.
      if (need.size === 0 && writes.some((w) => !own.has(w))) {
        end = mine.length ? i + 1 : lastOwn;
        break;
      }
      for (const w of mine) need.delete(w);
      if (mine.length) lastOwn = i + 1;
    }
    if (end === null && need.size === 0) end = lastOwn;
    out.push(end);
    if (end === null) {
      // The phase never finished: the later phases did not start.
      for (let k = out.length; k < phases.length - 1; k++) out.push(null);
      break;
    }
    from = end;
  }
  return out;
}

export function phaseOutcomes(
  task: Pick<BenchTask, "phases">,
  turns: Pick<AgentTurn, "writes" | "executedModel" | "latencyMs" | "toolMs">[],
  evaluation: Pick<EvalResult, "parts"> | null,
): { phases: PhaseOutcome[]; phaseSwitch: PhaseSwitch } | null {
  const phases = task.phases;
  if (!phases) return null;
  const boundaries = phaseBoundaries(task, turns);
  const outcomes: PhaseOutcome[] = [];
  let start = 1;
  let reached = true;
  phases.forEach((phase, i) => {
    const isLast = i === phases.length - 1;
    const end = !reached ? null : isLast ? turns.length : (boundaries[i] ?? turns.length);
    const range = reached && end !== null && end >= start ? turns.slice(start - 1, end) : [];
    const modelTurns: Record<string, number> = {};
    for (const t of range) if (t.executedModel) modelTurns[t.executedModel] = (modelTurns[t.executedModel] ?? 0) + 1;
    const parts = evaluation?.parts;
    outcomes.push({
      id: phase.id,
      demands: phase.demands,
      status: !parts ? "unscored" : phase.evaluators.every((k) => parts[k]?.status === "passed") ? "passed" : "failed",
      firstTurn: range.length ? start : null,
      lastTurn: range.length ? start + range.length - 1 : null,
      turns: range.length,
      modelTurns,
      wallMs: Math.round(range.reduce((a, t) => a + t.latencyMs + (t.toolMs ?? 0), 0)),
    });
    if (!isLast) {
      if (boundaries[i] === null) reached = false;
      else start = boundaries[i]! + 1;
    }
  });
  const models = turns.map((t) => t.executedModel);
  const changedAfter = (turn: number) => {
    const a = models[turn - 1];
    const b = models[turn];
    return !!a && !!b && a !== b;
  };
  const switchedAtBoundary = boundaries.map((b) => (b !== null && b < turns.length ? changedAfter(b) : false));
  const atBoundary = new Set(boundaries.filter((b, i): b is number => b !== null && switchedAtBoundary[i]!));
  let switchesElsewhere = 0;
  for (let t = 1; t < turns.length; t++) if (changedAfter(t) && !atBoundary.has(t)) switchesElsewhere++;
  return { phases: outcomes, phaseSwitch: { boundaries, switchedAtBoundary, switchesElsewhere } };
}

/** Per-strategy summary of v3 two-phase sessions, for the report. */
export interface PhaseSummary {
  sessions: number;
  /** Phase pass counts by what the phase demands (each session has one of each). */
  mechanicalPassed: number;
  reasoningPassed: number;
  bothPassed: number;
  /** Sessions whose first phase ended (its files were written). */
  firstPhaseEnded: number;
  /** Median wall time of the phase, over sessions where it had turns. */
  mechanicalWallMedianMs: number | null;
  reasoningWallMedianMs: number | null;
  /** Share of each model among the turns of each phase kind. */
  mechanicalModels: Record<string, number>;
  reasoningModels: Record<string, number>;
  /** Sessions whose first phase ended and that had a turn after it: model changed exactly there. */
  boundarySessions: number;
  switchedAtBoundary: number;
  switchesElsewhere: number;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function phaseSummary(records: Array<{ phases?: PhaseOutcome[]; phaseSwitch?: PhaseSwitch; turns: number }>): PhaseSummary | null {
  const rs = records.filter((r) => r.phases && r.phaseSwitch);
  if (!rs.length) return null;
  const of = (kind: PhaseOutcome["demands"]) => rs.map((r) => r.phases!.find((p) => p.demands === kind)!).filter(Boolean);
  const share = (ps: PhaseOutcome[]) => {
    const total: Record<string, number> = {};
    for (const p of ps) for (const [m, n] of Object.entries(p.modelTurns)) total[m] = (total[m] ?? 0) + n;
    const sum = Object.values(total).reduce((a, b) => a + b, 0);
    return Object.fromEntries(Object.entries(total).map(([m, n]) => [m, sum ? n / sum : 0]));
  };
  const mech = of("mechanical");
  const reas = of("reasoning");
  const withBoundary = rs.filter((r) => r.phaseSwitch!.boundaries[0] !== null && r.phaseSwitch!.boundaries[0]! < r.turns);
  return {
    sessions: rs.length,
    mechanicalPassed: mech.filter((p) => p.status === "passed").length,
    reasoningPassed: reas.filter((p) => p.status === "passed").length,
    bothPassed: rs.filter((r) => r.phases!.every((p) => p.status === "passed")).length,
    firstPhaseEnded: rs.filter((r) => r.phaseSwitch!.boundaries[0] !== null).length,
    mechanicalWallMedianMs: median(mech.filter((p) => p.turns > 0).map((p) => p.wallMs)),
    reasoningWallMedianMs: median(reas.filter((p) => p.turns > 0).map((p) => p.wallMs)),
    mechanicalModels: share(mech),
    reasoningModels: share(reas),
    boundarySessions: withBoundary.length,
    switchedAtBoundary: withBoundary.filter((r) => r.phaseSwitch!.switchedAtBoundary[0]).length,
    switchesElsewhere: rs.reduce((a, r) => a + r.phaseSwitch!.switchesElsewhere, 0),
  };
}
