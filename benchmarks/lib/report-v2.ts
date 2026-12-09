import { createHash } from "node:crypto";
import { fmtEstimated, fmtEstimates, fmtPartial, partialTotal, percentile, tokenEstimateSummary, tokensComplete, type RunRecord, type TokenEstimateSummary } from "./report.js";
import { TOKEN_ESTIMATE_METHOD } from "./token-estimate.js";
import { phaseSummary } from "./phases.js";
import type { BenchTask } from "./tasks.js";

/** Routy's session id pattern (src/core/sessions/session-id.ts). */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Session id within Routy's pattern ([A-Za-z0-9._:-], <= 128): strategy "/" becomes ".". */
export function sessionIdFor(runTag: string, strategy: string, taskId: string, run: number, attempt: number): string {
  const strat = strategy.replace(/[^A-Za-z0-9._:-]/g, ".");
  let id = `bench-${runTag}-${strat}-${taskId}-r${run}-a${attempt}`;
  if (id.length > 128) id = `bench-${runTag}-${createHash("sha256").update(id).digest("hex").slice(0, 24)}-r${run}-a${attempt}`;
  if (!SESSION_ID_PATTERN.test(id)) throw new Error(`bad session id ${id}`);
  return id;
}

/** Small seeded PRNG for the interleaved run order (reproducible from --seed). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Wilson score interval (95%) for k successes out of n. */
export function wilson(k: number, n: number, z = 1.96): [number, number] | null {
  if (n === 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

/** Exact two-sided sign test p-value on discordant pairs (wins vs losses). */
export function signTestP(wins: number, losses: number): number | null {
  const n = wins + losses;
  if (n === 0) return null;
  const k = Math.min(wins, losses);
  let tail = 0;
  let c = 1; // C(n, 0)
  for (let i = 0; i <= k; i++) {
    tail += c;
    c = (c * (n - i)) / (i + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

export interface Paired {
  wins: number;
  losses: number;
  bothPass: number;
  bothFail: number;
  pairs: number;
  p: number | null;
}

/** Pairs by (task, run); eval errors excluded. */
export function paired(records: RunRecord[], a: string, b: string): Paired {
  const out = { wins: 0, losses: 0, bothPass: 0, bothFail: 0, pairs: 0 };
  const ok = (r: RunRecord) => r.failureKind !== "eval_error";
  for (const r of records.filter((x) => x.strategy === a && ok(x))) {
    const o = records.find((x) => x.strategy === b && x.taskId === r.taskId && x.run === r.run && ok(x));
    if (!o) continue;
    out.pairs++;
    const pa = r.status === "passed";
    const pb = o.status === "passed";
    if (pa && !pb) out.wins++;
    else if (!pa && pb) out.losses++;
    else if (pa) out.bothPass++;
    else out.bothFail++;
  }
  return { ...out, p: signTestP(out.wins, out.losses) };
}

export interface SessionSummary {
  strategy: string;
  runs: number;
  passed: number;
  passRate: number;
  wilson95: [number, number] | null;
  passRateExclInfra: number | null;
  tasks: number;
  tasksPassedAllRuns: number;
  tasksPassedAnyRun: number;
  taxonomy: Record<string, number>;
  evalErrors: number;
  wallMeanMs: number | null;
  wallMedianMs: number | null;
  wallP95Ms: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  tokensPerSuccess: number | null;
  /** Token figures are lower bounds: some sessions lack usage for some or all turns. */
  tokensPartial: boolean;
  /** Sessions whose token counts are complete, of all scored sessions. */
  tokenSessionsComplete: number;
  /** Issue #11: estimates for the requests without provider usage (never part of the provider totals above). */
  tokenEstimates: TokenEstimateSummary;
  /** Requests slower than SLOW_REQUEST_MS, and the sessions containing one. */
  slowRequests: number;
  sessionsWithSlowRequest: number;
  maxRequestMs: number | null;
  /** Where the session-action counts came from. */
  sessionActionsSource: "gateway_telemetry" | "response_headers" | "mixed" | "none";
  toolCalls: number;
  avgTurns: number | null;
  failedRequests: number;
  fallbacks: number | null;
  avgModelSwitches: number | null;
  sessionsWithSwitch: number;
  maxSwitches: number;
  sessionActions: Record<string, number>;
  firstTurnModels: Record<string, number>;
  phases: Record<string, number>;
  cost: { known: boolean; totalUsd: number | null; perSuccessUsd: number | null; note: string };
  /** Agent replies cut off at max_tokens (issue #8). */
  cutOffs: CutOffSummary;
}

export interface CutOffSummary {
  /** Sessions with at least one turn cut off at max_tokens. */
  sessions: number;
  /** Of those, sessions that still passed (only possible after a continuation, or a cut-off that carried tool calls). */
  passed: number;
  /** Of those, sessions that ended because of a cut-off (incomplete_length). */
  endedByCutOff: number;
  /** Turns cut off at max_tokens, over all sessions. */
  turns: number;
  /** Truncation policies the summarised runs used (records without one predate it: "end"). */
  policies: Array<"end" | "continue">;
}

/**
 * Why runs already in a result directory cannot be resumed with `value` for a run-wide setting,
 * or null when they can. Records without the setting predate it and used `legacy`.
 */
function settingConflict(previous: RunRecord[], flag: string, value: string, get: (r: RunRecord) => string | undefined, legacy: string): string | null {
  const other = [...new Set(previous.map((r) => get(r) ?? legacy))].filter((v) => v !== value);
  if (other.length === 0) return null;
  return `its runs used ${flag} ${other.join(", ")}, but this run uses ${value}; one result directory must use one ${flag} value. Pass ${flag} ${other[0]} to resume it.`;
}

/** Why runs already in a result directory cannot be resumed with `policy`, or null when they can. */
export function truncationPolicyConflict(previous: RunRecord[], policy: "end" | "continue"): string | null {
  return settingConflict(previous, "--on-truncation", policy, (r) => r.onTruncation, "end");
}

/** Same for the agent tool set (issue #10). Records without one used "write-only". */
export function toolsetConflict(previous: RunRecord[], toolset: "edit" | "write-only"): string | null {
  return settingConflict(previous, "--toolset", toolset, (r) => r.toolset, "write-only");
}

/**
 * The tool set behind the quality scores for `version`, when it differs from this run's (issue
 * #10): routing must not be tuned on one tool set and measured on another. A file without
 * `toolsets` predates edit_file, so its counts came from write-only runs. Null when the file
 * has no scores for `version` or the tool sets match.
 */
export function qualityToolsetConflict(
  quality: { datasetVersion?: string; toolsets?: Record<string, string> } | null,
  version: string,
  toolset: "edit" | "write-only",
): string | null {
  if (!quality?.datasetVersion?.split("+").includes(version)) return null;
  const scored = quality.toolsets?.[version] ?? "write-only";
  return scored === toolset ? null : scored;
}

export function cutOffSummary(rs: RunRecord[]): CutOffSummary {
  const hit = rs.filter((r) => (r.lengthTruncations ?? 0) > 0);
  return {
    sessions: hit.length,
    passed: hit.filter((r) => r.status === "passed").length,
    endedByCutOff: hit.filter((r) => failureClass(r) === "incomplete_length").length,
    turns: sum(rs.map((r) => r.lengthTruncations ?? 0)),
    policies: [...new Set(rs.map((r) => r.onTruncation ?? "end"))].sort(),
  };
}

/**
 * Benchmark-client per-request timeout, identical for every strategy and model. Raised from 300 s (v2 dev run,
 * 2026-12-07) to 600 s before any v2 holdout run: a 300 s cut-off ended one long reasoning turn as an infra error.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;

/** Requests slower than this are reported separately (they still count normally). */
export const SLOW_REQUEST_MS = 300_000;

/** Turns of one session that exceeded SLOW_REQUEST_MS (1-based turn numbers). */
export function slowTurnsOf(turns: { latencyMs: number; executedModel: string | null }[], thresholdMs = SLOW_REQUEST_MS): { turn: number; model: string | null; latencyMs: number }[] {
  return turns.flatMap((t, i) => (t.latencyMs > thresholdMs ? [{ turn: i + 1, model: t.executedModel, latencyMs: Math.round(t.latencyMs) }] : []));
}

/**
 * Session actions of a run: the gateway's persisted decisions when telemetry enrichment ran (authoritative),
 * otherwise the x-routy-session-action response headers.
 */
export function sessionActionsOf(r: RunRecord): { actions: (string | null)[]; source: "gateway_telemetry" | "response_headers" } {
  const fromDb = r.routing?.sessionActions;
  if (fromDb && fromDb.length > 0 && fromDb.some((a) => a !== "none")) return { actions: fromDb, source: "gateway_telemetry" };
  return { actions: r.sessionActions ?? [], source: "response_headers" };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const avg = (xs: number[]) => (xs.length ? sum(xs) / xs.length : null);
const inc = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

export function failureClass(r: RunRecord): string {
  if (r.status === "passed") return "passed";
  if (r.failureKind) return r.failureKind;
  if (r.status === "error") return "error_infra";
  if (r.status === "incomplete") return "incomplete_turns";
  return r.status; // failed | invalid
}

export function sessionSummary(strategy: string, all: RunRecord[]): SessionSummary {
  const evalErrors = all.filter((r) => r.failureKind === "eval_error").length;
  const rs = all.filter((r) => r.failureKind !== "eval_error");
  const n = rs.length;
  const passed = rs.filter((r) => r.status === "passed").length;
  const infra = rs.filter((r) => failureClass(r) === "error_infra").length;
  const taxonomy: Record<string, number> = {};
  for (const r of rs) inc(taxonomy, failureClass(r));
  const byTask = new Map<string, RunRecord[]>();
  for (const r of rs) byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r]);
  const responded = rs.filter((r) => failureClass(r) !== "error_infra");
  const walls = responded.map((r) => r.wallMs ?? r.latencyMs);
  // Known values are summed; a session without counts (or with partial per-turn usage) makes the total a lower bound.
  const inTok = partialTotal(rs, (r) => r.inputTokens);
  const outTok = partialTotal(rs, (r) => r.outputTokens);
  const reasTok = partialTotal(rs, (r) => r.reasoningTokens);
  const tokensPartial = !inTok.complete || !outTok.complete;
  const sessionActions: Record<string, number> = {};
  const firstTurnModels: Record<string, number> = {};
  const phases: Record<string, number> = {};
  const actionSources = new Set<string>();
  for (const r of rs) {
    const { actions, source } = sessionActionsOf(r);
    if (actions.length) actionSources.add(source);
    for (const a of actions) inc(sessionActions, a ?? "none");
    if (r.modelPerTurn[0]) inc(firstTurnModels, r.modelPerTurn[0]);
    for (const ph of r.routing?.phases ?? []) inc(phases, ph);
  }
  const switches = rs.map((r) => r.modelSwitches ?? 0);
  const enriched = rs.filter((r) => r.routing);
  const unknownCost = rs.filter((r) => !r.costKnown).length;
  const totalCost = unknownCost === 0 && rs.length ? sum(rs.map((r) => r.costUsd ?? 0)) : null;
  return {
    strategy,
    runs: n,
    passed,
    passRate: n ? passed / n : 0,
    wilson95: wilson(passed, n),
    passRateExclInfra: n - infra ? passed / (n - infra) : null,
    tasks: byTask.size,
    tasksPassedAllRuns: [...byTask.values()].filter((x) => x.every((r) => r.status === "passed")).length,
    tasksPassedAnyRun: [...byTask.values()].filter((x) => x.some((r) => r.status === "passed")).length,
    taxonomy,
    evalErrors,
    wallMeanMs: avg(walls),
    wallMedianMs: percentile(walls, 0.5),
    wallP95Ms: percentile(walls, 0.95),
    inputTokens: inTok.value,
    outputTokens: outTok.value,
    reasoningTokens: reasTok.value,
    tokensPerSuccess: passed && (inTok.value !== null || outTok.value !== null) ? ((inTok.value ?? 0) + (outTok.value ?? 0)) / passed : null,
    tokensPartial,
    tokenSessionsComplete: rs.filter((r) => typeof r.inputTokens === "number" && typeof r.outputTokens === "number" && tokensComplete(r)).length,
    tokenEstimates: tokenEstimateSummary(rs),
    slowRequests: sum(rs.map((r) => r.slowTurns?.length ?? 0)),
    sessionsWithSlowRequest: rs.filter((r) => (r.slowTurns?.length ?? 0) > 0).length,
    maxRequestMs: rs.some((r) => typeof r.maxTurnLatencyMs === "number") ? Math.max(...rs.map((r) => r.maxTurnLatencyMs ?? 0)) : null,
    sessionActionsSource: actionSources.size === 0 ? "none" : actionSources.size > 1 ? "mixed" : (([...actionSources][0]) as "gateway_telemetry" | "response_headers"),
    toolCalls: sum(rs.map((r) => r.toolCalls)),
    avgTurns: avg(rs.map((r) => r.turns)),
    failedRequests: infra,
    fallbacks: enriched.length ? sum(enriched.map((r) => r.routing!.fallbacks)) : null,
    avgModelSwitches: avg(switches),
    sessionsWithSwitch: switches.filter((x) => x > 0).length,
    maxSwitches: switches.length ? Math.max(...switches) : 0,
    sessionActions,
    firstTurnModels,
    phases,
    cost:
      totalCost !== null
        ? { known: true, totalUsd: totalCost, perSuccessUsd: passed ? totalCost / passed : null, note: "provider-priced" }
        : { known: false, totalUsd: null, perSuccessUsd: null, note: `unavailable: ${unknownCost}/${n} runs used models without pricing (never treated as zero)` },
    cutOffs: cutOffSummary(rs),
  };
}

const pct = (x: number | null) => (x === null ? "–" : `${(x * 100).toFixed(1)}%`);
const sec = (x: number | null) => (x === null ? "–" : `${(x / 1000).toFixed(1)} s`);
const num = (x: number | null, d = 0) => (x === null ? "–" : x.toFixed(d));
const dist = (m: Record<string, number>) =>
  Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ×${v}`)
    .join(", ") || "–";

export const PRIMARY_BASELINE = "auto:balanced";
export const PRIMARY_TREATMENTS = ["session:adaptive/balanced", "session:strict/balanced"];

export function renderSessionReport(records: RunRecord[], strategies: string[], tasks: BenchTask[]): string {
  const L: string[] = [];
  const sums = strategies.map((s) => sessionSummary(s, records.filter((r) => r.strategy === s)));
  L.push("");
  L.push("## Session-level results (v2)");
  L.push("");
  L.push(
    "Each run is one agent session. **Pass rate CI** is a Wilson 95% interval over runs; repeated runs of the same task are not independent, so it overstates precision. Tasks passed in all / any run is the task-level view. Wall time includes tool execution and excludes infrastructure errors.",
  );
  L.push("");
  L.push("| Strategy | Pass rate | 95% CI (runs) | Pass rate excl. infra errors | Tasks passed all runs / any run | Mean wall | Median wall | p95 wall | Avg turns | Tool calls | Input tok | Output tok | Reasoning tok | Tokens / success | Avg model switches | Sessions with a switch | Fallbacks | Cost |");
  L.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    L.push(
      `| \`${s.strategy}\` | ${pct(s.passRate)} (${s.passed}/${s.runs}) | ${s.wilson95 ? `${pct(s.wilson95[0])}–${pct(s.wilson95[1])}` : "–"} | ${pct(s.passRateExclInfra)} | ${s.tasksPassedAllRuns} / ${s.tasksPassedAnyRun} of ${s.tasks} | ${sec(s.wallMeanMs)} | ${sec(s.wallMedianMs)} | ${sec(s.wallP95Ms)} | ${num(s.avgTurns, 1)} | ${s.toolCalls} | ${fmtPartial(s.inputTokens, !s.tokensPartial)} | ${fmtPartial(s.outputTokens, !s.tokensPartial)} | ${fmtPartial(s.reasoningTokens, !s.tokensPartial)} | ${fmtPartial(s.tokensPerSuccess, !s.tokensPartial)} | ${num(s.avgModelSwitches, 2)} | ${s.sessionsWithSwitch}/${s.runs} | ${s.fallbacks ?? "–"} | ${s.cost.known ? `$${s.cost.totalUsd!.toFixed(6)}` : "unavailable"} |`,
    );
  }
  L.push("");
  L.push("Cost is **unavailable** wherever a model has no pricing (NVIDIA NIM free tier): unknown cost is never counted as zero. `Tokens / success` is a proxy, not money (all tokens spent, failed sessions included, per passed session).");
  const partial = records.filter((r) => strategies.includes(r.strategy) && r.failureKind !== "eval_error" && !(typeof r.inputTokens === "number" && typeof r.outputTokens === "number" && tokensComplete(r)));
  if (partial.length) {
    L.push("");
    L.push(
      `\`≥N\` marks a lower bound: ${partial.length} session(s) lack token usage for some turns (a request that failed or timed out reports none); their known turns are still counted: ${partial
        .map((r) => `\`${r.strategy}\` ${r.taskId} r${r.run} (${r.tokenCoverage ? `${r.tokenCoverage.turnsWithUsage}/${r.tokenCoverage.turns} turns` : "no usage"})`)
        .join("; ")}.`,
    );
  }
  L.push("");

  // Issue #11: provider counts and estimates side by side, never mixed in one figure.
  if (sums.some((s) => s.tokenEstimates.runsMissingUsage > 0)) {
    L.push("### Token counts");
    L.push("");
    L.push(
      `Provider-reported counts (\`≥N\`: lower bound) next to estimates for the requests whose provider reported no usage, made with ${TOKEN_ESTIMATE_METHOD}. Estimates are marked \`~\` and are not provider counts; for a stream that failed midway the output estimate covers only what arrived.`,
    );
    L.push("");
    L.push("| Strategy | Input tok (provider) | Output tok (provider) | Without provider usage | Estimated for those requests (in / out) | Total incl. estimates (in / out) |");
    L.push("|---|---|---|---|---|---|");
    for (const s of sums) {
      const e = s.tokenEstimates;
      L.push(
        `| \`${s.strategy}\` | ${fmtPartial(s.inputTokens, !s.tokensPartial)} | ${fmtPartial(s.outputTokens, !s.tokensPartial)} | ${e.runsMissingUsage ? `${e.runsMissingUsage} of ${s.runs} sessions, ${e.turnsMissingUsage} request(s)` : "none"} | ${fmtEstimates(e)} | ${fmtEstimated(e.totalInput, e)} / ${fmtEstimated(e.totalOutput, e)} |`,
      );
    }
    const old = sums.reduce((a, s) => a + s.tokenEstimates.runsWithoutEstimate, 0);
    if (old) {
      L.push("");
      L.push(`${old} session(s) without usage predate token estimates: totals that include them are still lower bounds (\`≥N\`, or \`≥~N\` where other sessions were estimated).`);
    }
    L.push("");
  }

  // v3 (issue #13): what happened in each phase of a two-phase session.
  const phaseRows = sums.map((s) => ({ s, p: phaseSummary(records.filter((r) => r.strategy === s.strategy && r.failureKind !== "eval_error")) })).filter((x) => x.p);
  if (phaseRows.length) {
    L.push("### Two-phase sessions (v3)");
    L.push("");
    L.push(
      "Each v3 task has a mechanical phase (any model passes it; speed matters) and a reasoning phase (only strong models pass it), in either order. A phase ends at the turn by which it has written its output files. Phase pass counts come from each phase's own evaluators; model shares are the share of that phase's turns each model served; \"switched at boundary\" counts sessions whose model changed exactly between the two phases.",
    );
    L.push("");
    L.push("| Strategy | Sessions | Mechanical phase passed | Reasoning phase passed | Both | First phase finished | Median wall: mechanical / reasoning | Mechanical-phase models | Reasoning-phase models | Switched at boundary | Other switches |");
    L.push("|---|---|---|---|---|---|---|---|---|---|---|");
    const models = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k.replace(/^nim-/, "")} ${pct(v)}`).join(", ") || "–";
    for (const { s, p } of phaseRows) {
      L.push(
        `| \`${s.strategy}\` | ${p!.sessions} | ${p!.mechanicalPassed}/${p!.sessions} | ${p!.reasoningPassed}/${p!.sessions} | ${p!.bothPassed}/${p!.sessions} | ${p!.firstPhaseEnded}/${p!.sessions} | ${sec(p!.mechanicalWallMedianMs)} / ${sec(p!.reasoningWallMedianMs)} | ${models(p!.mechanicalModels)} | ${models(p!.reasoningModels)} | ${p!.switchedAtBoundary}/${p!.boundarySessions} | ${p!.switchesElsewhere} |`,
      );
    }
    L.push("");
  }

  L.push("### Cut-off replies");
  L.push("");
  L.push(
    "Agent turns cut off at `max_tokens`. Under `--on-truncation continue` the agent is asked to carry on, so a session can recover (for example after the gateway switched models); under `end` the first cut-off without tool calls ends the session. Policies are listed per strategy; runs with different policies are not comparable.",
  );
  L.push("");
  L.push("| Strategy | Policy | Sessions with a cut-off | Passed after a cut-off | Ended by a cut-off | Cut-off turns |");
  L.push("|---|---|---|---|---|---|");
  for (const s of sums) {
    const c = s.cutOffs;
    L.push(`| \`${s.strategy}\` | ${c.policies.join(", ") || "–"} | ${c.sessions}/${s.runs} | ${c.passed}/${c.sessions} | ${c.endedByCutOff}/${c.sessions} | ${c.turns} |`);
  }
  L.push("");

  L.push(`### Requests over ${SLOW_REQUEST_MS / 1000} s`);
  L.push("");
  L.push(`Single requests slower than ${SLOW_REQUEST_MS / 1000} s, reported separately. They count normally in every rate (a request is only cut off at the client timeout, which is the same for every strategy and model).`);
  L.push("");
  L.push("| Strategy | Slow requests | Sessions with one | Slowest request |");
  L.push("|---|---|---|---|");
  for (const s of sums) L.push(`| \`${s.strategy}\` | ${s.slowRequests} | ${s.sessionsWithSlowRequest}/${s.runs} | ${sec(s.maxRequestMs)} |`);
  const slowList = records.filter((r) => strategies.includes(r.strategy) && (r.slowTurns?.length ?? 0) > 0);
  if (slowList.length) {
    L.push("");
    for (const r of slowList) for (const t of r.slowTurns!) L.push(`- \`${r.strategy}\` ${r.taskId} run ${r.run}, turn ${t.turn}: ${t.model ?? "?"}, ${sec(t.latencyMs)} (session ${r.status}${r.failureKind ? `/${r.failureKind}` : ""})`);
  }
  L.push("");

  L.push("### Failure taxonomy");
  L.push("");
  const kinds = ["passed", "failed", "invalid", "incomplete_turns", "incomplete_length", "incomplete_timeout", "error_infra"];
  L.push("| Strategy | " + kinds.join(" | ") + " | eval_error (excluded) |");
  L.push("|---|" + kinds.map(() => "---").join("|") + "|---|");
  for (const s of sums) L.push(`| \`${s.strategy}\` | ${kinds.map((k) => s.taxonomy[k] ?? 0).join(" | ")} | ${s.evalErrors} |`);
  L.push("");
  L.push("- `error_infra`: gateway/provider/HTTP/timeout failure after client retries (not a model-quality signal, but kept in the pass-rate denominator). `eval_error`: the evaluator itself failed; excluded from every denominator.");
  L.push("- `incomplete_turns`: hit the turn limit; `incomplete_length`: final reply cut at max_tokens; `incomplete_timeout`: exceeded the task's wall-clock budget (slow picks are penalised by design).");
  L.push("");

  L.push("### Primary comparison (named before the run)");
  L.push("");
  L.push(`Paired by (task, run) against \`${PRIMARY_BASELINE}\` (request-level routing, affinity disabled). Wins = treatment passed and baseline failed. p = exact two-sided sign test on discordant pairs. This is the only contrast that isolates session affinity.`);
  L.push("");
  L.push("| Treatment | Pairs | Wins | Losses | Both pass | Both fail | Sign-test p |");
  L.push("|---|---|---|---|---|---|---|");
  for (const t of PRIMARY_TREATMENTS.filter((x) => strategies.includes(x) && strategies.includes(PRIMARY_BASELINE))) {
    const p = paired(records, t, PRIMARY_BASELINE);
    L.push(`| \`${t}\` | ${p.pairs} | ${p.wins} | ${p.losses} | ${p.bothPass} | ${p.bothFail} | ${p.p === null ? "– (no discordant pairs)" : p.p.toFixed(3)} |`);
  }
  L.push("");

  const fixed = strategies.filter((s) => s.startsWith("fixed:"));
  const routed = strategies.filter((s) => !s.startsWith("fixed:"));
  if (fixed.length && routed.length) {
    L.push("### Secondary: routed strategies vs each fixed model (paired wins / losses)");
    L.push("");
    L.push("| Strategy | " + fixed.map((f) => `vs \`${f.slice(6)}\``).join(" | ") + " |");
    L.push("|---|" + fixed.map(() => "---").join("|") + "|");
    for (const r of routed) L.push(`| \`${r}\` | ${fixed.map((f) => { const p = paired(records, r, f); return `${p.wins} / ${p.losses}`; }).join(" | ")} |`);
    L.push("");
  }

  L.push("### Routing behaviour inside sessions");
  L.push("");
  L.push("Session actions come from the gateway's persisted routing decisions when telemetry is available (otherwise from the `x-routy-session-action` response headers); `forced_switch` includes switches caused by a pre-response fallback.");
  L.push("");
  L.push("| Strategy | First-turn model | Session actions (all turns) | Source | Task phases (gateway classifier) |");
  L.push("|---|---|---|---|---|");
  for (const s of sums) L.push(`| \`${s.strategy}\` | ${dist(s.firstTurnModels)} | ${dist(s.sessionActions)} | ${s.sessionActionsSource.replace("_", " ")} | ${dist(s.phases)} |`);
  L.push("");

  const types = [...new Set(tasks.map((t) => t.taskType ?? t.category))].sort();
  L.push("### Pass rate by task type");
  L.push("");
  L.push("| Task type | Tasks | " + strategies.map((s) => `\`${s}\``).join(" | ") + " |");
  L.push("|---|---|" + strategies.map(() => "---").join("|") + "|");
  for (const ty of types) {
    const ids = new Set(tasks.filter((t) => (t.taskType ?? t.category) === ty).map((t) => t.id));
    const cells = strategies.map((s) => {
      const rs = records.filter((r) => r.strategy === s && ids.has(r.taskId) && r.failureKind !== "eval_error");
      return rs.length ? `${rs.filter((r) => r.status === "passed").length}/${rs.length}` : "–";
    });
    L.push(`| ${ty} | ${ids.size} | ${cells.join(" | ")} |`);
  }
  L.push("");

  const evalErr = records.filter((r) => r.failureKind === "eval_error");
  if (evalErr.length) {
    L.push("### Evaluator errors (excluded)");
    L.push("");
    for (const r of evalErr) L.push(`- \`${r.strategy}\` ${r.taskId} run ${r.run}: ${r.detail.slice(0, 200)}`);
    L.push("");
  }
  return L.join("\n");
}
