import { describe, expect, it } from "vitest";
import { DEFAULT_INFRA_POLICY, runPlan, type InfraPolicy } from "../../../benchmarks/lib/infra-policy.js";
import type { RunRecord } from "../../../benchmarks/lib/report.js";

// H-20: sessions are almost all model wait time; run several at once, one per model.

const rec = (key: string, status: RunRecord["status"], attempt: number): RunRecord => {
  const [strategy, taskId, run] = key.split("|");
  return {
    strategy: strategy!, taskId: taskId!, split: "holdout", category: "c", routedCategory: null, routedComplexity: null, run: Number(run), status,
    detail: status === "error" ? "turn 1: provider_timeout" : "", modelPerTurn: ["m"], decisionIds: [], requestIds: [], turns: 1, toolCalls: 0,
    retries: 0, ttftMs: 1, latencyMs: 1, inputTokens: 1, outputTokens: 1, reasoningTokens: null, costUsd: null, costKnown: false,
    finishReason: "stop", startedAt: "2026-12-09T10:00:00.000Z", attempt, ...(status === "error" ? { failureKind: "error_infra" as const } : {}),
  };
};
const policy = (over: Partial<InfraPolicy> = {}): InfraPolicy => ({ ...DEFAULT_INFRA_POLICY, retries: 0, pauseAfter: 0, ...over });
const tick = () => new Promise((r) => setTimeout(r, 5));

/** Jobs keyed "lane|task|run"; each run takes `ms` and returns the scripted outcome. */
function harness(keys: string[], opts: { concurrency: number; outcome?: (key: string, attempt: number) => RunRecord["status"]; ms?: number; policy?: Partial<InfraPolicy> }) {
  let active = 0;
  let maxActive = 0;
  const activeLanes = new Set<string>();
  const laneClash: string[] = [];
  const order: string[] = [];
  const slept: number[] = [];
  const attempts = new Map<string, number>();
  const result = runPlan(
    keys.map((key) => ({ key })),
    {
      prior: new Map(),
      nextAttempt: (k) => (attempts.get(k) ?? 0) + 1,
      run: async ({ key }, attempt) => {
        attempts.set(key, attempt);
        const lane = key.split("|")[0]!;
        if (activeLanes.has(lane)) laneClash.push(key);
        activeLanes.add(lane);
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(key);
        await new Promise((r) => setTimeout(r, opts.ms ?? 10));
        active--;
        activeLanes.delete(lane);
        return rec(key, opts.outcome?.(key, attempt) ?? "passed", attempt);
      },
      policy: policy(opts.policy),
      sleep: async (ms) => {
        slept.push(ms);
        await tick();
      },
      concurrency: opts.concurrency,
      lane: ({ key }) => key.split("|")[0]!,
    },
  );
  return { result, stats: () => ({ maxActive, laneClash, order, slept }) };
}

describe("runPlan with --concurrency (H-20)", () => {
  const keys = ["fixed:a|t1|1", "fixed:a|t2|1", "fixed:b|t1|1", "fixed:b|t2|1", "fixed:c|t1|1", "fixed:c|t2|1"];

  it("runs up to N sessions at once, never two in the same lane, and every job once", async () => {
    const h = harness(keys, { concurrency: 3 });
    const r = await h.result;
    const s = h.stats();
    expect(s.maxActive).toBe(3);
    expect(s.laneClash).toEqual([]);
    expect([...r.latest.keys()].sort()).toEqual([...keys].sort());
    expect(r.ran).toHaveLength(6);
  });

  it("is limited by lanes: with one lane it runs sequentially whatever the concurrency", async () => {
    const h = harness(["fixed:a|t1|1", "fixed:a|t2|1", "fixed:a|t3|1"], { concurrency: 3 });
    await h.result;
    expect(h.stats().maxActive).toBe(1);
  });

  it("keeps the infrastructure guard global: a pause holds new sessions, a stop leaves the rest not run", async () => {
    const h = harness(keys, { concurrency: 2, outcome: () => "error", policy: { pauseAfter: 2, pauseMs: 100, maxPauseMs: 100 } });
    const r = await h.result;
    expect(h.stats().slept).toEqual([100]); // one pause after 2 consecutive errors, across sessions
    expect(r.stopped).not.toBeNull();
    expect(r.ran.length + r.stopped!.notRun).toBe(keys.length);
    expect(r.stopped!.notRun).toBeGreaterThan(0);
  });

  it("re-attempts infra errors at the end with the same scheduler", async () => {
    const h = harness(keys, { concurrency: 3, outcome: (key, attempt) => (key.endsWith("t1|1") && attempt === 1 ? "error" : "passed"), policy: { retries: 1, retryCooldownMs: 50 } });
    const r = await h.result;
    expect(r.ran).toHaveLength(9);
    for (const k of keys) expect(r.latest.get(k)!.status).toBe("passed");
    expect(h.stats().laneClash).toEqual([]);
  });

  it("concurrency 1 keeps plan order exactly", async () => {
    const h = harness(keys, { concurrency: 1 });
    await h.result;
    expect(h.stats().order).toEqual(keys);
  });

  /** A run whose sessions and pause end only when the test says so. */
  function controlled(keys: string[], concurrency: number, policyOver: Partial<InfraPolicy>) {
    const finish = new Map<string, (status: RunRecord["status"]) => void>();
    const started: string[] = [];
    let endPause: () => void = () => {};
    const pauses: number[] = [];
    const result = runPlan(
      keys.map((key) => ({ key })),
      {
        prior: new Map(),
        nextAttempt: () => 1,
        run: ({ key }, attempt) => {
          started.push(key);
          return new Promise<RunRecord>((resolve) => finish.set(key, (st) => resolve(rec(key, st, attempt))));
        },
        policy: policy(policyOver),
        sleep: (ms) => {
          pauses.push(ms);
          return new Promise<void>((r) => (endPause = r));
        },
        concurrency,
        lane: ({ key }) => key.split("|")[0]!,
      },
    );
    const flush = () => new Promise((r) => setImmediate(r));
    return { result, started, pauses, finish: async (k: string, st: RunRecord["status"]) => (finish.get(k)!(st), flush()), endPause: async () => (endPause(), flush()), flush };
  }

  it("a session that passes during a pause does not let a new one start before the pause ends", async () => {
    const c = controlled(["a|t|1", "b|t|1", "c|t|1", "d|t|1", "e|t|1"], 3, { pauseAfter: 2, pauseMs: 1_000, maxPauseMs: 10_000 });
    await c.flush();
    expect(c.started).toEqual(["a|t|1", "b|t|1", "c|t|1"]);
    await c.finish("a|t|1", "error"); // a's slot goes to d
    await c.finish("b|t|1", "error"); // 2 in a row: pause
    expect(c.pauses).toEqual([1_000]);
    await c.finish("c|t|1", "passed"); // passes during the pause: its slot frees
    expect(c.started).not.toContain("e|t|1"); // e waits for the pause
    await c.endPause();
    expect(c.started).toContain("e|t|1");
    await c.finish("d|t|1", "passed");
    await c.finish("e|t|1", "passed");
    expect((await c.result).stopped).toBeNull();
  });

  it("errors that arrive during a pause do not start a second, overlapping pause", async () => {
    const c = controlled(["a|t|1", "b|t|1", "c|t|1"], 3, { pauseAfter: 1, pauseMs: 1_000, maxPauseMs: 1_000 });
    await c.flush();
    await c.finish("a|t|1", "error"); // pause 1
    await c.finish("b|t|1", "error"); // same outage: waits for pause 1
    await c.finish("c|t|1", "error");
    expect(c.pauses).toEqual([1_000]);
    await c.endPause();
    const r = await c.result;
    expect(r.pauses).toHaveLength(1);
  });

  it("when a session throws, the others finish and are recorded before the error is rethrown", async () => {
    let finishB: () => void = () => {};
    const ran: string[] = [];
    const result = runPlan(
      ["a|t|1", "b|t|1", "c|t|1"].map((key) => ({ key })),
      {
        prior: new Map(),
        nextAttempt: () => 1,
        run: async ({ key }) => {
          if (key === "a|t|1") throw new Error("evaluator crashed");
          if (key === "b|t|1") await new Promise<void>((r) => (finishB = r));
          ran.push(key);
          return rec(key, "passed", 1);
        },
        policy: policy(),
        sleep: async () => {},
        concurrency: 2,
        lane: ({ key }) => key.split("|")[0]!,
      },
    );
    let settled = false;
    const outcome = result.then(() => "resolved", (e: Error) => e.message).finally(() => (settled = true));
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false); // b is still running
    finishB();
    expect(await outcome).toBe("evaluator crashed");
    expect(ran).toEqual(["b|t|1"]); // c never started
  });
});

