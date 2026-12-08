import { describe, expect, it } from "vitest";
import {
  COMPARABILITY_GAP,
  DEFAULT_INFRA_POLICY,
  fmtDuration,
  InfraGuard,
  isInfraError,
  renderInfraSection,
  runPlan,
  summarizeInfra,
  type InfraPolicy,
} from "../../../benchmarks/lib/infra-policy.js";
import type { RunRecord } from "../../../benchmarks/lib/report.js";

// Issue #12 (H-12): a provider slowdown made run 2 non-comparable (26/29 infra errors in run 2).

const rec = (strategy: string, taskId: string, run: number, status: RunRecord["status"], extra: Partial<RunRecord> = {}): RunRecord => ({
  strategy, taskId, split: "holdout", category: "code_generation", routedCategory: null, routedComplexity: null, run, status, detail: status === "error" ? "turn 1: provider_timeout: slow" : "",
  modelPerTurn: ["m"], decisionIds: [], requestIds: [], turns: 1, toolCalls: 0, retries: 0, ttftMs: 1, latencyMs: 1,
  inputTokens: 1, outputTokens: 1, reasoningTokens: null, costUsd: null, costKnown: false, finishReason: "stop", startedAt: "2026-12-09T10:00:00.000Z",
  ...(status === "error" && !extra.failureKind ? { failureKind: "error_infra" as const } : {}), ...extra,
});
const policy = (over: Partial<InfraPolicy> = {}): InfraPolicy => ({ ...DEFAULT_INFRA_POLICY, ...over });

describe("fmtDuration", () => {
  it("uses seconds, minutes or hours", () => {
    expect(fmtDuration(500)).toBe("0.5 s");
    expect(fmtDuration(45_000)).toBe("45 s");
    expect(fmtDuration(600_000)).toBe("10 min");
    expect(fmtDuration(5_400_000)).toBe("1.5 h");
  });
});

describe("isInfraError", () => {
  it("is an error that is not an evaluator fault", () => {
    expect(isInfraError(rec("A", "t", 1, "error"))).toBe(true);
    expect(isInfraError({ status: "error" })).toBe(true); // v1 errors have no failureKind
    expect(isInfraError(rec("A", "t", 1, "error", { failureKind: "eval_error" }))).toBe(false);
    expect(isInfraError(rec("A", "t", 1, "failed"))).toBe(false);
    expect(isInfraError(rec("A", "t", 1, "incomplete", { failureKind: "incomplete_turns" }))).toBe(false);
  });
});

describe("InfraGuard", () => {
  it("pauses after N consecutive infra errors, resets on any other outcome, and stops past the budget", async () => {
    const slept: number[] = [];
    const g = new InfraGuard(policy({ pauseAfter: 2, pauseMs: 100, maxPauseMs: 250 }), async (ms) => void slept.push(ms));
    const err = rec("A", "t", 1, "error");
    expect(await g.after(err)).toBe("continue");
    expect(await g.after(rec("A", "t", 1, "failed"))).toBe("continue"); // resets
    expect(await g.after(err)).toBe("continue");
    expect(await g.after(err)).toBe("continue"); // 2 in a row: pause 1
    expect(slept).toEqual([100]);
    expect(await g.after(err)).toBe("continue");
    expect(await g.after(err)).toBe("continue"); // pause 2 (200 of 250)
    expect(slept).toEqual([100, 100]);
    expect(await g.after(err)).toBe("continue");
    expect(await g.after(err)).toBe("stop"); // a third pause would reach 300 > 250
    expect(g.pauses).toHaveLength(2);
    expect(g.pauses[0]).toMatchObject({ ms: 100, afterErrors: 2 });
  });

  it("never pauses when pauseAfter is 0", async () => {
    const g = new InfraGuard(policy({ pauseAfter: 0 }), async () => {
      throw new Error("must not sleep");
    });
    for (let i = 0; i < 10; i++) expect(await g.after(rec("A", "t", 1, "error"))).toBe("continue");
  });
});

describe("runPlan", () => {
  type Job = { key: string; outcomes: RunRecord["status"][] };
  const job = (key: string, ...outcomes: RunRecord["status"][]): Job => ({ key, outcomes });
  /** Each job returns its next scripted outcome per attempt. */
  function harness(jobs: Job[], over: Partial<InfraPolicy> = {}, prior = new Map<string, RunRecord>()) {
    const calls: string[] = [];
    const slept: number[] = [];
    const attempts = new Map<string, number>();
    for (const [k] of prior) attempts.set(k, 1);
    const run = async (j: Job, attempt: number) => {
      calls.push(`${j.key}#${attempt}`);
      attempts.set(j.key, attempt);
      const [s, t, r] = j.key.split("|");
      return rec(s!, t!, Number(r), j.outcomes[Math.min(attempt - 1 - (prior.has(j.key) ? 1 : 0), j.outcomes.length - 1)]!, { attempt });
    };
    const result = runPlan(jobs, {
      prior,
      nextAttempt: (k) => (attempts.get(k) ?? 0) + 1,
      run,
      policy: policy({ retryCooldownMs: 50, pauseMs: 100, ...over }),
      sleep: async (ms) => void slept.push(ms),
    });
    return { result, calls, slept };
  }

  it("re-attempts infra-errored sessions after a cooldown at the end; only the latest attempt counts", async () => {
    const { result, calls, slept } = harness([job("A|t1|1", "passed"), job("A|t2|1", "error", "passed"), job("B|t1|1", "error", "error")], { retries: 1, pauseAfter: 0 });
    const r = await result;
    expect(calls).toEqual(["A|t1|1#1", "A|t2|1#1", "B|t1|1#1", "A|t2|1#2", "B|t1|1#2"]);
    expect(slept).toEqual([50]);
    expect(r.latest.get("A|t2|1")).toMatchObject({ status: "passed", attempt: 2 });
    expect(r.latest.get("B|t1|1")).toMatchObject({ status: "error", attempt: 2 });
    expect(r.ran).toHaveLength(5);
    expect(r.stopped).toBeNull();
  });

  it("runs as many re-attempt rounds as configured, and none with retries 0", async () => {
    const two = await harness([job("A|t|1", "error", "error", "passed")], { retries: 2, pauseAfter: 0 }).result;
    expect(two.latest.get("A|t|1")).toMatchObject({ status: "passed", attempt: 3 });
    const none = harness([job("A|t|1", "error", "passed")], { retries: 0 });
    expect((await none.result).latest.get("A|t|1")).toMatchObject({ status: "error", attempt: 1 });
    expect(none.calls).toEqual(["A|t|1#1"]);
  });

  it("never re-attempts an evaluator error", async () => {
    const jobs = [{ key: "A|t|1", outcomes: ["error"] as RunRecord["status"][] }];
    const calls: number[] = [];
    const r = await runPlan(jobs, {
      prior: new Map(),
      nextAttempt: () => calls.length + 1,
      run: async (_j, attempt) => (calls.push(attempt), rec("A", "t", 1, "error", { failureKind: "eval_error", attempt })),
      policy: policy({ retries: 3 }),
      sleep: async () => {},
    });
    expect(calls).toEqual([1]);
    expect(r.latest.get("A|t|1")!.failureKind).toBe("eval_error");
  });

  it("stops cleanly when the outage outlasts the pause budget, reporting what did not run", async () => {
    const jobs = ["a", "b", "c", "d", "e", "f"].map((t) => job(`A|${t}|1`, "error"));
    const { result, slept } = harness(jobs, { pauseAfter: 2, pauseMs: 100, maxPauseMs: 100, retries: 1 });
    const r = await result;
    expect(slept).toEqual([100]); // one pause, then the next burst stops the run
    expect(r.stopped).toMatchObject({ notRun: 2, pendingRetries: 4 });
    expect(r.ran).toHaveLength(4);
    expect(r.latest.has("A|e|1")).toBe(false);
  });

  it("an early stop on a resume keeps the already-scored sessions after the stop point, and does not count them as not run", async () => {
    const prior = new Map<string, RunRecord>([
      ["A|e|1", rec("A", "e", 1, "passed", { attempt: 1 })],
      ["A|f|1", rec("A", "f", 1, "error", { attempt: 1 })],
      ["A|g|1", rec("A", "g", 1, "failed", { attempt: 1 })],
    ]);
    const jobs = ["a", "b", "c", "d", "e", "f", "g"].map((t) => job(`A|${t}|1`, "error"));
    const r = await harness(jobs, { pauseAfter: 2, pauseMs: 100, maxPauseMs: 100, retries: 1 }, prior).result;
    // Stops at d: e and g were already scored and stay in the results; only f is left to run.
    expect(r.stopped).toMatchObject({ notRun: 1 });
    expect(r.latest.get("A|e|1")).toMatchObject({ status: "passed" });
    expect(r.latest.get("A|g|1")).toMatchObject({ status: "failed" });
    expect(r.latest.has("A|f|1")).toBe(false);
    expect([...r.latest.keys()]).toEqual(["A|a|1", "A|b|1", "A|c|1", "A|d|1", "A|e|1", "A|g|1"]);
  });

  it("a re-attempt round starts with a clean error count: one error there neither pauses nor stops", async () => {
    // Main pass: 2 trailing errors (one short of a pause). The first retry must not complete the burst.
    const jobs = [job("A|a|1", "passed"), job("A|b|1", "error", "error", "passed"), job("A|c|1", "error", "passed")];
    const { result, slept } = harness(jobs, { pauseAfter: 3, pauseMs: 100, maxPauseMs: 100, retries: 2 });
    const r = await result;
    expect(r.stopped).toBeNull();
    expect(slept).toEqual([50, 50]); // only the two cooldowns, no pause
    expect(r.latest.get("A|b|1")).toMatchObject({ status: "passed", attempt: 3 });
  });

  it("skips the cooldown when the main pass has just paused", async () => {
    const jobs = [job("A|a|1", "error", "passed"), job("A|b|1", "error", "passed")];
    const { result, slept } = harness(jobs, { pauseAfter: 2, pauseMs: 100, maxPauseMs: 1_000, retries: 1 });
    await result;
    expect(slept).toEqual([100]); // the pause after the last main-pass job, then straight into re-attempts
  });

  it("on resume keeps scored sessions and runs errored ones again as the next attempt", async () => {
    const prior = new Map<string, RunRecord>([
      ["A|t1|1", rec("A", "t1", 1, "failed", { attempt: 1 })],
      ["A|t2|1", rec("A", "t2", 1, "error", { attempt: 1 })],
    ]);
    const { result, calls } = harness([job("A|t1|1", "passed"), job("A|t2|1", "passed")], { retries: 0 }, prior);
    const r = await result;
    expect(calls).toEqual(["A|t2|1#2"]);
    expect(r.latest.get("A|t1|1")).toMatchObject({ status: "failed" }); // kept, not re-run
    expect(r.latest.get("A|t2|1")).toMatchObject({ status: "passed", attempt: 2 });
  });
});

describe("summarizeInfra and the report section", () => {
  // Run 1 is clean; run 2 hits an outage on 3 of 4 sessions, two of which recover on re-attempt.
  const all = [
    rec("A", "t1", 1, "passed", { attempt: 1 }),
    rec("A", "t2", 1, "passed", { attempt: 1 }),
    rec("B", "t1", 1, "failed", { attempt: 1 }),
    rec("B", "t2", 1, "passed", { attempt: 1 }),
    rec("A", "t1", 2, "error", { attempt: 1 }),
    rec("A", "t2", 2, "error", { attempt: 1 }),
    rec("B", "t1", 2, "error", { attempt: 1 }),
    rec("B", "t2", 2, "passed", { attempt: 1 }),
    rec("A", "t1", 2, "passed", { attempt: 2, startedAt: "2026-12-09T12:00:00.000Z" }),
    rec("A", "t2", 2, "failed", { attempt: 2 }),
    rec("B", "t1", 2, "error", { attempt: 2 }),
  ];
  const latest = new Map(all.map((r) => [`${r.strategy}|${r.taskId}|${r.run}`, r]));
  const scored = [...latest.values()];
  const s = summarizeInfra(all, scored, { policy: DEFAULT_INFRA_POLICY, pauses: [], stopped: null });

  it("counts first-attempt infra errors per run, and flags runs that are not comparable", () => {
    expect(s.perRun).toEqual([
      { run: 1, sessions: 4, firstAttemptInfraErrors: 0, finalInfraErrors: 0 },
      { run: 2, sessions: 4, firstAttemptInfraErrors: 3, finalInfraErrors: 1 },
    ]);
    expect(s.comparability).toMatchObject({ comparable: false, worstRun: 2, bestRun: 1 });
    expect(s.comparability!.maxGap).toBeCloseTo(0.75);
    expect(COMPARABILITY_GAP).toBe(0.1);
  });

  it("per strategy: first-attempt infra errors, recovered, still errors; and every re-attempted session", () => {
    expect(s.perStrategy).toEqual([
      { strategy: "A", firstAttemptInfraErrors: 2, recovered: 2, stillInfraErrors: 0 },
      { strategy: "B", firstAttemptInfraErrors: 1, recovered: 0, stillInfraErrors: 1 },
    ]);
    expect(s.reattempted.map((r) => `${r.strategy}/${r.taskId}/${r.run}:${r.attempts.map((a) => a.status).join(">")}`)).toEqual([
      "A/t1/2:error/error_infra>passed",
      "A/t2/2:error/error_infra>failed",
      "B/t1/2:error/error_infra>error/error_infra",
    ]);
  });

  it("orders attempts of older records (no attempt field) by their position in runs.jsonl", () => {
    const old = [rec("A", "t", 1, "error"), rec("A", "t", 1, "passed")].map(({ attempt: _a, ...r }) => r as RunRecord);
    const o = summarizeInfra(old, [old[1]!], { policy: DEFAULT_INFRA_POLICY, pauses: [], stopped: null });
    expect(o.reattempted[0]!.attempts.map((a) => [a.attempt, a.status])).toEqual([
      [1, "error/error_infra"],
      [2, "passed"],
    ]);
    expect(o.perStrategy[0]).toMatchObject({ firstAttemptInfraErrors: 1, recovered: 1 });
  });

  it("renders the policy, the per-run table, the comparability warning, recoveries, re-attempts, pauses and an early stop", () => {
    const md = renderInfraSection({
      ...s,
      pauses: [{ at: "2026-12-09T11:00:00.000Z", ms: 600_000, afterErrors: 3 }],
      stopped: { at: "2026-12-09T13:00:00.000Z", notRun: 5, pendingRetries: 1 },
    }).join("\n");
    expect(md).toContain("## Infrastructure errors and re-attempts");
    expect(md).toContain("re-attempted 1 more time(s) at the end of the run (after 5 min)");
    expect(md).toContain("the run pauses 10 min, and it stops cleanly after 1 h of pauses");
    expect(md).toContain("| 2 | 4 | 3 (75.0%) | 1 |");
    expect(md).toContain("**Runs are not comparable:** run 2's first-attempt infrastructure-error rate is 75.0 points higher than run 1's");
    expect(md).toContain("| `A` | 2 | 2 | 0 |");
    expect(md).toContain("- `A` t1 run 2: attempt 1 error/error_infra (turn 1: provider_timeout: slow) at 2026-12-09T10:00:00.000Z → attempt 2 passed at 2026-12-09T12:00:00.000Z");
    expect(md).toContain("Pauses: 2026-12-09T11:00:00.000Z for 10 min after 3 consecutive infrastructure errors.");
    expect(md).toContain("**The run stopped early** at 2026-12-09T13:00:00.000Z");
    expect(md).toContain("Continue with `--resume <this directory>`.");
  });

  it("says so when there were no infra errors, and does not warn about comparable runs", () => {
    const clean = summarizeInfra(all.slice(0, 4), all.slice(0, 4), { policy: DEFAULT_INFRA_POLICY, pauses: [], stopped: null });
    const md = renderInfraSection(clean).join("\n");
    expect(md).toContain("No infrastructure errors.");
    expect(md).not.toContain("not comparable");
  });
});
