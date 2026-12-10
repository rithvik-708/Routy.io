import type { RunRecord } from "./report.js";

/**
 * Infrastructure-error policy for flaky providers (issue #12).
 *
 * In the 2026-12-07 v2 holdout a provider slowdown produced 26 of 29 infrastructure errors in
 * run 2 (ultra: 10/12 passes in run 1, 4/12 in run 2), so the two runs measured different
 * conditions. An infrastructure error (no answer from the model: timeout, rate limit, provider
 * or network failure) is not a model outcome. The policy:
 *
 * 1. Re-attempt: a session whose latest attempt ended in an infrastructure error is run again
 *    at the end of the run, after a cooldown, up to `retries` extra rounds. Every attempt is kept
 *    (runs.jsonl, the report); only a session's latest attempt is scored. Evaluator errors are
 *    never re-attempted: a retry cannot fix the harness.
 * 2. Pause: after `pauseAfter` consecutive infrastructure errors (across sessions) the harness
 *    pauses `pauseMs` instead of burning sessions on an outage. Once pausing would exceed
 *    `maxPauseMs` in total, it stops cleanly: results so far are written and the run can be
 *    continued later with --resume.
 * 3. Report: infrastructure errors per run (first attempts, which reflect provider conditions)
 *    with a comparability warning, per strategy, every re-attempted session, every pause and an
 *    early stop.
 *
 * --resume continues a result directory: sessions whose latest attempt passed, failed or was
 * otherwise scored are kept; sessions whose latest attempt was an error (infrastructure or
 * evaluator) are run again as a new attempt. Re-attempts from a resume are reported like in-run
 * ones.
 */
export interface InfraPolicy {
  /** Extra attempts for a session whose latest attempt was an infrastructure error (0 = none). */
  retries: number;
  /** Wait before each re-attempt round (ms). */
  retryCooldownMs: number;
  /** Consecutive infrastructure errors that trigger a pause (0 = never pause). */
  pauseAfter: number;
  pauseMs: number;
  /** Total pausing allowed before the run stops cleanly (ms). */
  maxPauseMs: number;
}

export const DEFAULT_INFRA_POLICY: InfraPolicy = {
  retries: 1,
  retryCooldownMs: 300_000,
  pauseAfter: 3,
  pauseMs: 600_000,
  maxPauseMs: 3_600_000,
};

/**
 * Runs whose first-attempt infrastructure-error rates differ by at least this many percentage
 * points are flagged as not comparable. A heuristic for the report, not a statistical test.
 */
export const COMPARABILITY_GAP = 0.1;

/** "45 s", "10 min", "1.5 h": a duration for logs and reports. */
export function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 100) / 10} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 6_000) / 10} min`;
  return `${Math.round(ms / 360_000) / 10} h`;
}

/** An infrastructure error: no model outcome (v2 `error_infra`; v1 errors). Evaluator errors are not. */
export function isInfraError(r: Pick<RunRecord, "status" | "failureKind">): boolean {
  return r.status === "error" && r.failureKind !== "eval_error";
}

export interface InfraPause {
  /** ISO time the pause started. */
  at: string;
  ms: number;
  /** Consecutive infrastructure errors that triggered it. */
  afterErrors: number;
}

/** Tracks consecutive infrastructure errors; pauses, and says when to stop. */
export class InfraGuard {
  consecutive = 0;
  pausedMs = 0;
  /** True when the last attempt ended in a pause: the outage has just had a full pause to clear. */
  justPaused = false;
  readonly pauses: InfraPause[] = [];

  constructor(
    private readonly policy: InfraPolicy,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly log: (msg: string) => void = () => {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The pause in progress, if any: every caller during it waits for the same pause. */
  private pausing: Promise<"continue"> | null = null;
  private stopped = false;

  /** Resolves when no pause is in progress (new sessions wait on this). */
  async idle(): Promise<void> {
    while (this.pausing) await this.pausing;
  }

  /**
   * Call after every attempt. Resolves "stop" when the outage outlasted maxPauseMs.
   * Safe with several sessions at once: results that arrive during a pause belong to the
   * outage that pause is for, so they wait for it instead of counting toward another one,
   * and once the guard has said stop, every later result is "stop" without another log line.
   */
  async after(rec: RunRecord): Promise<"continue" | "stop"> {
    if (this.stopped) return "stop";
    if (this.pausing) return this.pausing;
    this.justPaused = false;
    if (!isInfraError(rec)) {
      this.consecutive = 0;
      return "continue";
    }
    this.consecutive++;
    if (this.policy.pauseAfter <= 0 || this.consecutive < this.policy.pauseAfter) return "continue";
    if (this.pausedMs + this.policy.pauseMs > this.policy.maxPauseMs) {
      this.log(`${this.consecutive} consecutive infrastructure errors and ${fmtDuration(this.pausedMs)} of pauses already (limit ${fmtDuration(this.policy.maxPauseMs)}): stopping the run`);
      this.stopped = true;
      return "stop";
    }
    this.log(`${this.consecutive} consecutive infrastructure errors: pausing ${fmtDuration(this.policy.pauseMs)}`);
    this.pauses.push({ at: this.now().toISOString(), ms: this.policy.pauseMs, afterErrors: this.consecutive });
    this.pausing = (async () => {
      try {
        await this.sleep(this.policy.pauseMs);
      } finally {
        this.pausedMs += this.policy.pauseMs;
        this.consecutive = 0;
        this.justPaused = true;
        this.pausing = null;
      }
      return "continue" as const;
    })();
    return this.pausing;
  }
}

export interface PlanJob {
  key: string;
}

export interface PlanResult {
  /** The scored (latest) record per job key, in plan order; jobs not reached are absent. */
  latest: Map<string, RunRecord>;
  /** Attempts run in this invocation, in order. */
  ran: RunRecord[];
  pauses: InfraPause[];
  /** Set when the guard stopped the run. */
  stopped: { at: string; notRun: number; pendingRetries: number } | null;
}

/**
 * Run a plan under the infrastructure-error policy.
 * - `prior`: the latest record per key from a resumed result directory. A scored one is kept; an
 *   error is run again as a new attempt.
 * - `run(job, attempt)` runs one attempt and persists it; `nextAttempt(key)` numbers attempts.
 * - `beforeJob` runs before each main-pass attempt (e.g. the pause between strategy blocks).
 * - `concurrency` (default 1): sessions run at once. With more than one, jobs start in plan
 *   order as slots free up, but never two at once in the same `lane` (the same fixed model, or
 *   the same routed strategy). A routed session can still land on a model a fixed session is
 *   using. The infrastructure guard stays global: errors count across all sessions in
 *   completion order, and a pause holds every new session until it ends. If a session throws,
 *   no new one starts, the ones in flight finish, and then the error is rethrown.
 *   Concurrency 1 is the sequential behaviour, unchanged.
 */
export async function runPlan<J extends PlanJob>(
  jobs: J[],
  deps: {
    prior: ReadonlyMap<string, RunRecord>;
    nextAttempt: (key: string) => number;
    run: (job: J, attempt: number) => Promise<RunRecord>;
    beforeJob?: (job: J) => Promise<void>;
    policy: InfraPolicy;
    sleep: (ms: number) => Promise<void>;
    log?: (msg: string) => void;
    now?: () => Date;
    concurrency?: number;
    lane?: (job: J) => string;
  },
): Promise<PlanResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const concurrency = Math.max(1, deps.concurrency ?? 1);
  const laneOf = (job: J) => deps.lane?.(job) ?? job.key;
  const guard = new InfraGuard(deps.policy, deps.sleep, log, now);
  const latest = new Map<string, RunRecord>();
  const ran: RunRecord[] = [];
  const attempt = async (job: J): Promise<"continue" | "stop"> => {
    const rec = await deps.run(job, deps.nextAttempt(job.key));
    latest.set(job.key, rec);
    ran.push(rec);
    return guard.after(rec);
  };
  const pending = () => jobs.filter((j) => {
    const r = latest.get(j.key);
    return r !== undefined && isInfraError(r);
  });
  /**
   * Stop with `notStarted` jobs left. Those whose prior record was already scored are still
   * part of the results; only the others were not run.
   */
  const stopWith = (notStarted: J[]) => {
    let notRun = 0;
    for (const job of notStarted) {
      const prior = deps.prior.get(job.key);
      if (prior && prior.status !== "error") latest.set(job.key, prior);
      else notRun++;
    }
    return { latest, ran, pauses: guard.pauses, stopped: { at: now().toISOString(), notRun, pendingRetries: pending().length } };
  };
  const keepPrior = (job: J) => {
    const prior = deps.prior.get(job.key);
    if (prior && prior.status !== "error") {
      latest.set(job.key, prior);
      return true;
    }
    return false;
  };

  /** Run `list` with up to `concurrency` sessions at once (one per lane). Returns the jobs never started when the guard stopped. */
  const runConcurrent = async (list: J[], mainPass: boolean): Promise<J[] | null> => {
    const waiting = [...list];
    const busy = new Set<string>();
    const inFlight = new Set<Promise<void>>();
    let stopped = false;
    const failed: { err?: unknown; any: boolean } = { any: false };
    const next = (): J | undefined => {
      for (let k = 0; k < waiting.length; k++) {
        const job = waiting[k]!;
        if (mainPass && keepPrior(job)) {
          waiting.splice(k--, 1);
          continue;
        }
        if (busy.has(laneOf(job))) continue;
        waiting.splice(k, 1);
        return job;
      }
      return undefined;
    };
    for (;;) {
      while (!stopped && !failed.any && inFlight.size < concurrency) {
        const job = next();
        if (!job) break;
        const lane = laneOf(job);
        busy.add(lane);
        const p: Promise<void> = (async () => {
          // A pause in progress holds every new session until it ends.
          await guard.idle();
          if (stopped || failed.any) {
            waiting.push(job);
            return;
          }
          if (mainPass) await deps.beforeJob?.(job);
          const rec = await deps.run(job, deps.nextAttempt(job.key));
          latest.set(job.key, rec);
          ran.push(rec);
          if ((await guard.after(rec)) === "stop") stopped = true;
        })()
          .catch((err: unknown) => {
            // Start nothing new; the sessions in flight finish and are recorded first.
            if (!failed.any) Object.assign(failed, { any: true, err });
          })
          .finally(() => {
          busy.delete(lane);
          inFlight.delete(p);
        });
        inFlight.add(p);
      }
      if (inFlight.size === 0) break;
      await Promise.race(inFlight);
    }
    if (failed.any) throw failed.err;
    return stopped ? waiting : null;
  };

  if (concurrency === 1) {
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i]!;
      if (keepPrior(job)) continue;
      await deps.beforeJob?.(job);
      if ((await attempt(job)) === "stop") return stopWith(jobs.slice(i + 1));
    }
  } else {
    const notStarted = await runConcurrent(jobs, true);
    if (notStarted) return stopWith(notStarted);
  }

  for (let round = 1; round <= deps.policy.retries; round++) {
    const retry = pending();
    if (retry.length === 0) break;
    // A pause that just ended is already the recovery time: no second wait straight after it.
    const cooldown = guard.justPaused ? 0 : deps.policy.retryCooldownMs;
    log(`re-attempting ${retry.length} session(s) that ended in an infrastructure error (round ${round} of ${deps.policy.retries})${cooldown > 0 ? ` after ${fmtDuration(cooldown)}` : ""}`);
    if (cooldown > 0) await deps.sleep(cooldown);
    // The round starts after a cooldown or a pause: errors from before it are not part of a
    // current outage, so one error here does not pause or stop the run.
    guard.consecutive = 0;
    if (concurrency === 1) {
      for (const job of retry) {
        if ((await attempt(job)) === "stop") return stopWith([]);
      }
    } else if (await runConcurrent(retry, false)) {
      return stopWith([]);
    }
  }
  return { latest, ran, pauses: guard.pauses, stopped: null };
}

export interface InfraSummary {
  policy: InfraPolicy;
  /** Per run index: sessions, first-attempt infrastructure errors, and those left after re-attempts. */
  perRun: Array<{ run: number; sessions: number; firstAttemptInfraErrors: number; finalInfraErrors: number }>;
  /** Largest gap between runs' first-attempt infrastructure-error rates, and whether it exceeds COMPARABILITY_GAP. */
  comparability: { maxGap: number; comparable: boolean; worstRun: number | null; bestRun: number | null } | null;
  perStrategy: Array<{ strategy: string; firstAttemptInfraErrors: number; recovered: number; stillInfraErrors: number }>;
  /** Sessions run more than once: every attempt's outcome, oldest first. */
  reattempted: Array<{ strategy: string; taskId: string; run: number; attempts: Array<{ attempt: number; status: string; detail: string; startedAt: string }> }>;
  pauses: InfraPause[];
  stopped: PlanResult["stopped"];
}

const keyOf = (r: Pick<RunRecord, "strategy" | "taskId" | "run">) => `${r.strategy}|${r.taskId}|${r.run}`;

/**
 * Summarise infrastructure errors over every attempt (resumed ones included) and the scored
 * (latest) records. Records without `attempt` predate it: their order in runs.jsonl is their
 * attempt order.
 */
export function summarizeInfra(allAttempts: RunRecord[], scored: RunRecord[], extra: { policy: InfraPolicy; pauses: InfraPause[]; stopped: PlanResult["stopped"] }): InfraSummary {
  const byKey = new Map<string, RunRecord[]>();
  for (const r of allAttempts) byKey.set(keyOf(r), [...(byKey.get(keyOf(r)) ?? []), r]);
  for (const [k, list] of byKey) byKey.set(k, list.map((r, i) => ({ r, i })).sort((a, b) => (a.r.attempt ?? a.i + 1) - (b.r.attempt ?? b.i + 1)).map((x) => x.r));
  const scoredKeys = new Set(scored.map(keyOf));
  const keys = [...byKey.keys()].filter((k) => scoredKeys.has(k));
  const first = (k: string) => byKey.get(k)![0]!;

  const runIdx = [...new Set(scored.map((r) => r.run))].sort((a, b) => a - b);
  const perRun = runIdx.map((run) => {
    const ks = keys.filter((k) => first(k).run === run);
    return {
      run,
      sessions: ks.length,
      firstAttemptInfraErrors: ks.filter((k) => isInfraError(first(k))).length,
      finalInfraErrors: scored.filter((r) => r.run === run && isInfraError(r)).length,
    };
  });
  let comparability: InfraSummary["comparability"] = null;
  if (perRun.length > 1) {
    const rates = perRun.filter((p) => p.sessions > 0).map((p) => ({ run: p.run, rate: p.firstAttemptInfraErrors / p.sessions }));
    const worst = rates.reduce((a, b) => (b.rate > a.rate ? b : a));
    const best = rates.reduce((a, b) => (b.rate < a.rate ? b : a));
    const maxGap = worst.rate - best.rate;
    comparability = { maxGap, comparable: maxGap < COMPARABILITY_GAP, worstRun: worst.run, bestRun: best.run };
  }

  const strategies = [...new Set(scored.map((r) => r.strategy))];
  const perStrategy = strategies.map((strategy) => {
    const ks = keys.filter((k) => first(k).strategy === strategy);
    const firstErr = ks.filter((k) => isInfraError(first(k)));
    return {
      strategy,
      firstAttemptInfraErrors: firstErr.length,
      recovered: firstErr.filter((k) => !isInfraError(byKey.get(k)!.at(-1)!)).length,
      stillInfraErrors: firstErr.filter((k) => isInfraError(byKey.get(k)!.at(-1)!)).length,
    };
  });
  const reattempted = keys
    .filter((k) => byKey.get(k)!.length > 1)
    .map((k) => {
      const list = byKey.get(k)!;
      return {
        strategy: list[0]!.strategy,
        taskId: list[0]!.taskId,
        run: list[0]!.run,
        attempts: list.map((r, i) => ({ attempt: r.attempt ?? i + 1, status: r.failureKind ? `${r.status}/${r.failureKind}` : r.status, detail: r.detail.slice(0, 160), startedAt: r.startedAt })),
      };
    });
  return { policy: extra.policy, perRun, comparability, perStrategy, reattempted, pauses: extra.pauses, stopped: extra.stopped };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/** The report section for an InfraSummary. */
export function renderInfraSection(s: InfraSummary): string[] {
  const L: string[] = [];
  L.push("## Infrastructure errors and re-attempts");
  L.push("");
  const p = s.policy;
  L.push(
    `Policy: a session whose latest attempt is an infrastructure error is re-attempted ${p.retries} more time(s) at the end of the run (after ${fmtDuration(p.retryCooldownMs)}); only its latest attempt is scored, and every attempt is listed below. ${p.pauseAfter > 0 ? `After ${p.pauseAfter} consecutive infrastructure errors the run pauses ${fmtDuration(p.pauseMs)}, and it stops cleanly after ${fmtDuration(p.maxPauseMs)} of pauses.` : "The run never pauses (--infra-pause-after 0)."} Evaluator errors are never re-attempted.`,
  );
  L.push("");
  if (s.stopped) {
    L.push(
      `**The run stopped early** at ${s.stopped.at} because infrastructure errors outlasted the pause budget: ${s.stopped.notRun} session(s) were not run and ${s.stopped.pendingRetries} still have an infrastructure error. Every rate below covers only what ran. Continue with \`--resume <this directory>\`.`,
    );
    L.push("");
  }
  if (s.perRun.length) {
    L.push("| Run | Sessions | Infra errors, first attempt | Infra errors after re-attempts |");
    L.push("|---|---|---|---|");
    for (const r of s.perRun) L.push(`| ${r.run} | ${r.sessions} | ${r.firstAttemptInfraErrors} (${pct(r.sessions ? r.firstAttemptInfraErrors / r.sessions : 0)}) | ${r.finalInfraErrors} |`);
    L.push("");
  }
  if (s.comparability && !s.comparability.comparable) {
    L.push(
      `**Runs are not comparable:** run ${s.comparability.worstRun}'s first-attempt infrastructure-error rate is ${(s.comparability.maxGap * 100).toFixed(1)} points higher than run ${s.comparability.bestRun}'s (threshold ${(COMPARABILITY_GAP * 100).toFixed(0)} points). Provider conditions differed; compare runs on rates that exclude infrastructure errors, and treat per-run differences as provider noise, not model differences.`,
    );
    L.push("");
  }
  if (s.perStrategy.some((x) => x.firstAttemptInfraErrors > 0)) {
    L.push("| Strategy | Infra errors, first attempt | Recovered by a re-attempt | Still infra errors |");
    L.push("|---|---|---|---|");
    for (const x of s.perStrategy) L.push(`| \`${x.strategy}\` | ${x.firstAttemptInfraErrors} | ${x.recovered} | ${x.stillInfraErrors} |`);
    L.push("");
  }
  if (s.reattempted.length) {
    L.push(`Re-attempted sessions (${s.reattempted.length}), every attempt oldest first; the last one is scored:`);
    L.push("");
    for (const r of s.reattempted) {
      L.push(`- \`${r.strategy}\` ${r.taskId} run ${r.run}: ${r.attempts.map((a) => `attempt ${a.attempt} ${a.status}${a.status.startsWith("error") ? ` (${a.detail.replace(/\n/g, " ").slice(0, 100)})` : ""} at ${a.startedAt}`).join(" → ")}`);
    }
    L.push("");
  }
  if (s.pauses.length) {
    L.push(`Pauses: ${s.pauses.map((x) => `${x.at} for ${fmtDuration(x.ms)} after ${x.afterErrors} consecutive infrastructure errors`).join("; ")}.`);
    L.push("");
  }
  if (!s.perStrategy.some((x) => x.firstAttemptInfraErrors > 0) && !s.pauses.length && !s.stopped) {
    L.push("No infrastructure errors.");
    L.push("");
  }
  return L;
}
