import type { PhaseOutcome, PhaseSwitch } from "./phases.js";
import { renderInfraSection, type InfraSummary } from "./infra-policy.js";
import { TOKEN_ESTIMATE_METHOD, type EstimatedTokens } from "./token-estimate.js";
import type { RunStatus } from "./evaluate.js";

export interface RunRecord {
  strategy: string;
  taskId: string;
  split: "dev" | "holdout";
  /** Author's label. */
  category: string;
  /** Routy's classifier output for the task's first request (from /v1/routing/explain), if available. */
  routedCategory: string | null;
  routedComplexity: string | null;
  run: number;
  status: RunStatus;
  detail: string;
  testOutputTail?: string;
  /** The session's transcript and workspace file, relative to the results directory (gitignored; #9). */
  artifact?: string;
  errorCode?: string;
  httpStatus?: number;
  /** Executed model per request (agent tasks make several requests). */
  modelPerTurn: (string | null)[];
  decisionIds: string[];
  requestIds: string[];
  turns: number;
  toolCalls: number;
  retries: number;
  /** Turns sent again after a pre-content 503/504/provider timeout (part of `retries`, H-21). */
  infraRetries?: number;
  ttftMs: number | null;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  costKnown: boolean;
  finishReason: string | null;
  startedAt: string;
  /** v3 two-phase tasks (issue #13): per-phase turns, models, time and status. */
  phases?: PhaseOutcome[];
  /** v3: where the phases ended, and whether the model changed there. */
  phaseSwitch?: PhaseSwitch;
  /**
   * Attempt number of this session (1 = first). Issue #12: an infrastructure-errored session is
   * re-attempted; every attempt is kept in runs.jsonl and only the latest is scored. Absent in
   * older records: their order in runs.jsonl is their attempt order.
   */
  attempt?: number;
  /** Filled from routing_decisions when DATABASE_URL is available. */
  routing?: {
    selectedModels: string[];
    fallbacks: number;
    qualitySources: string[];
    sessionActions?: string[];
    sessionReasons?: string[];
    phases?: string[];
  };
  // ---- v2 (multi-turn agent sessions)
  taskType?: string;
  complexity?: string | null;
  sessionId?: string;
  /**
   * Failure taxonomy (v2): error_infra = gateway/provider/timeout (status error); eval_error =
   * evaluator fault (status error, excluded from denominators); incomplete_* = no final answer.
   */
  failureKind?: "error_infra" | "eval_error" | "incomplete_turns" | "incomplete_length" | "incomplete_timeout";
  /** End-to-end wall time including tool execution. */
  wallMs?: number | null;
  toolMs?: number;
  /** Changes of executed model between consecutive turns. */
  modelSwitches?: number;
  sessionActions?: (string | null)[];
  lengthTruncations?: number;
  /**
   * Harness policy for cut-off agent replies this run used (issue #8). Absent in records written
   * before it was recorded: those runs used "end", the default at the time.
   */
  onTruncation?: "end" | "continue";
  /** v2 agent tool set this run used (issue #10). Absent in older records: "write-only". */
  toolset?: "edit" | "write-only";
  endedBy?: string;
  /** Turns that reported token usage, of all turns. Fewer than all: the run's token counts are lower bounds. */
  tokenCoverage?: { turnsWithUsage: number; turns: number };
  /**
   * Issue #11: ESTIMATED tokens for the requests whose provider usage was missing, kept apart from
   * the provider-reported inputTokens / outputTokens (which never include estimates).
   */
  estimatedTokens?: EstimatedTokens;
  /** Requests slower than the slow-request threshold (300 s), recorded separately (v2). */
  slowTurns?: { turn: number; model: string | null; latencyMs: number }[];
  /** Slowest single request of the run. */
  maxTurnLatencyMs?: number | null;
}

/** True when every turn reported usage (records without coverage info are taken as complete). */
export function tokensComplete(r: RunRecord): boolean {
  return !r.tokenCoverage || r.tokenCoverage.turnsWithUsage === r.tokenCoverage.turns;
}

/**
 * A total over runs that tolerates missing values: known values are summed and never replaced by 0.
 * `complete` is false when any run lacks the value or has only partial per-turn usage: `value` is then a lower bound.
 */
export interface PartialTotal {
  value: number | null;
  complete: boolean;
  runsWithValue: number;
  runs: number;
}

export function partialTotal(records: RunRecord[], pick: (r: RunRecord) => number | null | undefined): PartialTotal {
  const known = records.map(pick).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  return {
    value: known.length ? known.reduce((a, b) => a + b, 0) : null,
    complete: known.length === records.length && records.every(tokensComplete),
    runsWithValue: known.length,
    runs: records.length,
  };
}

/**
 * Issue #11: provider-reported totals plus ESTIMATES for the requests without provider usage.
 * Estimates are summed separately and only ever shown labelled ("~N").
 */
export interface TokenEstimateSummary {
  /** Runs with at least one request whose provider usage was missing. */
  runsMissingUsage: number;
  /** Requests (turns) without provider usage, across those runs. */
  turnsMissingUsage: number;
  /** Estimated tokens for those requests only. */
  estimatedInput: number;
  estimatedOutput: number;
  /** Provider-reported tokens plus the estimates. */
  totalInput: number;
  totalOutput: number;
  /** Runs missing usage that carry no estimate (written before estimates existed): totals stay lower bounds. */
  runsWithoutEstimate: number;
}

/** Runs whose token counts are incomplete: no provider count for some requests. */
export const missingUsage = (r: RunRecord) => !(typeof r.inputTokens === "number" && typeof r.outputTokens === "number" && tokensComplete(r));

export function tokenEstimateSummary(records: RunRecord[]): TokenEstimateSummary {
  const missing = records.filter(missingUsage);
  const est = (r: RunRecord) => r.estimatedTokens;
  return {
    runsMissingUsage: missing.length,
    turnsMissingUsage: missing.reduce((a, r) => a + (est(r)?.turns ?? (r.tokenCoverage ? r.tokenCoverage.turns - r.tokenCoverage.turnsWithUsage : r.turns)), 0),
    estimatedInput: records.reduce((a, r) => a + (est(r)?.input ?? 0), 0),
    estimatedOutput: records.reduce((a, r) => a + (est(r)?.output ?? 0), 0),
    totalInput: records.reduce((a, r) => a + (r.inputTokens ?? 0) + (est(r)?.input ?? 0), 0),
    totalOutput: records.reduce((a, r) => a + (r.outputTokens ?? 0) + (est(r)?.output ?? 0), 0),
    runsWithoutEstimate: missing.filter((r) => !est(r)).length,
  };
}

/** The estimates for the requests without usage: "~in / ~out", "not estimated" when every such run predates estimates, "–" when none is missing. */
export function fmtEstimates(s: Pick<TokenEstimateSummary, "runsMissingUsage" | "runsWithoutEstimate" | "estimatedInput" | "estimatedOutput">): string {
  if (s.runsMissingUsage === 0) return "–";
  if (s.runsWithoutEstimate === s.runsMissingUsage) return "not estimated (records predate estimates)";
  return `~${s.estimatedInput} / ~${s.estimatedOutput}${s.runsWithoutEstimate ? ` (${s.runsMissingUsage - s.runsWithoutEstimate} of ${s.runsMissingUsage} runs)` : ""}`;
}

/** "~N" for a total that includes estimates ("≥~N" if some missing usage has no estimate); plain N when nothing was estimated. */
export function fmtEstimated(total: number, s: Pick<TokenEstimateSummary, "runsMissingUsage" | "runsWithoutEstimate">): string {
  const n = Math.round(total);
  if (s.runsMissingUsage === 0) return String(n);
  if (s.runsWithoutEstimate === s.runsMissingUsage) return `≥${n}`; // nothing estimated: still the provider lower bound
  return `${s.runsWithoutEstimate > 0 ? "≥" : ""}~${n}`;
}

/** "–" when nothing is known, "≥N" for a lower bound, "N" when complete. */
export function fmtPartial(value: number | null, complete: boolean, digits = 0): string {
  if (value === null) return "–";
  return `${complete ? "" : "≥"}${value.toFixed(digits)}`;
}

export interface StrategySummary {
  strategy: string;
  runs: number;
  passed: number;
  failed: number;
  invalid: number;
  incomplete: number;
  error: number;
  completionRate: number;
  passRate: number;
  costAvgUsd: number | null;
  costMedianUsd: number | null;
  unknownCostRuns: number;
  costPerSuccessUsd: number | null;
  costPerSuccessNote: string;
  tokensPerSuccess: number | null;
  /** tokensPerSuccess is a lower bound (some runs lack token counts). */
  tokensPerSuccessPartial: boolean;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  latencyAvgMs: number | null;
  ttftAvgMs: number | null;
  ttftP50Ms: number | null;
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  /** Runs whose provider reported both token counts for every request (the averages above use those with a count). */
  runsWithCompleteTokens: number;
  /** Issue #11: estimates for the requests without provider usage. */
  tokenEstimates: TokenEstimateSummary;
  avgToolCalls: number;
  avgToolCallsAgentTasks: number | null;
  retryFrequency: number;
  runsWithRetry: number;
  fallbacks: number | null;
  passRateByRun: number[];
  passRateStdDev: number | null;
  modelDistribution: Record<string, number>;
}

export function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo]! + (s[hi]! - s[lo]!) * (idx - lo);
}
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const nums = (xs: (number | null)[]) => xs.filter((x): x is number => typeof x === "number" && Number.isFinite(x));

export function summarize(strategy: string, records: RunRecord[], agentTaskIds: Set<string>): StrategySummary {
  const n = records.length;
  const count = (s: RunStatus) => records.filter((r) => r.status === s).length;
  const passed = count("passed");
  const responded = records.filter((r) => r.status !== "error");
  const known = records.filter((r) => r.costKnown && r.costUsd !== null).map((r) => r.costUsd!);
  const unknownCostRuns = records.filter((r) => !r.costKnown).length;
  // Tokens spent across all runs (failed ones included) per success; missing counts make it a lower bound, not null.
  const totalTokens = partialTotal(records, (r) => (r.inputTokens === null && r.outputTokens === null ? null : (r.inputTokens ?? 0) + (r.outputTokens ?? 0)));
  const totalTokensComplete = totalTokens.complete && records.every((r) => r.inputTokens !== null && r.outputTokens !== null);
  const runIdx = [...new Set(records.map((r) => r.run))].sort((a, b) => a - b);
  const passRateByRun = runIdx.map((i) => {
    const rs = records.filter((r) => r.run === i);
    return rs.length ? rs.filter((r) => r.status === "passed").length / rs.length : 0;
  });
  const mean = avg(passRateByRun);
  const sd = passRateByRun.length > 1 && mean !== null ? Math.sqrt(passRateByRun.reduce((a, x) => a + (x - mean) ** 2, 0) / (passRateByRun.length - 1)) : null;
  const dist: Record<string, number> = {};
  for (const r of records) for (const m of new Set(r.modelPerTurn.filter((x): x is string => !!x))) dist[m] = (dist[m] ?? 0) + 1;
  const agent = records.filter((r) => agentTaskIds.has(r.taskId));
  const enriched = records.filter((r) => r.routing);

  let costPerSuccessUsd: number | null = null;
  let costPerSuccessNote: string;
  if (passed === 0) costPerSuccessNote = "undefined: no successful tasks";
  else if (unknownCostRuns > 0) costPerSuccessNote = `unknown: ${unknownCostRuns}/${n} runs used models without pricing (never treated as free)`;
  else {
    costPerSuccessUsd = known.reduce((a, b) => a + b, 0) / passed;
    costPerSuccessNote = "total inference cost / successful tasks";
  }

  return {
    strategy,
    runs: n,
    passed,
    failed: count("failed"),
    invalid: count("invalid"),
    incomplete: count("incomplete"),
    error: count("error"),
    completionRate: n ? (count("passed") + count("failed")) / n : 0,
    passRate: n ? passed / n : 0,
    costAvgUsd: unknownCostRuns === 0 ? avg(known) : null,
    costMedianUsd: unknownCostRuns === 0 ? percentile(known, 0.5) : null,
    unknownCostRuns,
    costPerSuccessUsd,
    costPerSuccessNote,
    tokensPerSuccess: passed && totalTokens.value !== null ? totalTokens.value / passed : null,
    tokensPerSuccessPartial: !totalTokensComplete,
    latencyP50Ms: percentile(responded.map((r) => r.latencyMs), 0.5),
    latencyP95Ms: percentile(responded.map((r) => r.latencyMs), 0.95),
    latencyAvgMs: avg(responded.map((r) => r.latencyMs)),
    ttftAvgMs: avg(nums(responded.map((r) => r.ttftMs))),
    ttftP50Ms: percentile(nums(responded.map((r) => r.ttftMs)), 0.5),
    avgInputTokens: avg(nums(records.map((r) => r.inputTokens))),
    avgOutputTokens: avg(nums(records.map((r) => r.outputTokens))),
    runsWithCompleteTokens: records.filter((r) => !missingUsage(r)).length,
    tokenEstimates: tokenEstimateSummary(records),
    avgToolCalls: avg(records.map((r) => r.toolCalls)) ?? 0,
    avgToolCallsAgentTasks: avg(agent.map((r) => r.toolCalls)),
    retryFrequency: n ? records.reduce((a, r) => a + r.retries, 0) / n : 0,
    runsWithRetry: records.filter((r) => r.retries > 0).length,
    fallbacks: enriched.length ? enriched.reduce((a, r) => a + (r.routing?.fallbacks ?? 0), 0) : null,
    passRateByRun,
    passRateStdDev: sd,
    modelDistribution: dist,
  };
}

/** Hindsight oracle over the fixed strategies: per task and run, a passing fixed model if any (fastest such). */
export function oracleRecords(records: RunRecord[]): RunRecord[] {
  const fixed = records.filter((r) => r.strategy.startsWith("fixed:"));
  const groups = new Map<string, RunRecord[]>();
  for (const r of fixed) {
    const k = `${r.taskId}#${r.run}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()].map((rs) => {
    const pass = rs.filter((r) => r.status === "passed").sort((a, b) => a.latencyMs - b.latencyMs);
    const pick = pass[0] ?? [...rs].sort((a, b) => a.latencyMs - b.latencyMs)[0]!;
    return { ...pick, strategy: "oracle" };
  });
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const ms = (x: number | null) => (x === null ? "–" : x >= 10_000 ? `${(x / 1000).toFixed(1)} s` : `${Math.round(x)} ms`);
const num = (x: number | null, d = 0) => (x === null ? "–" : x.toFixed(d));
const usd = (x: number | null) => (x === null ? "unknown" : `$${x.toFixed(6)}`);

export interface ReportMeta {
  datasetVersion: string;
  split: string;
  runs: number;
  /** Sessions run at once (--concurrency); absent in runs made before it existed (= 1). */
  concurrency?: number;
  startedAt: string;
  finishedAt: string;
  gitSha: string;
  gitDirty: boolean;
  configHashes: Record<string, string | null>;
  qualityScores: { present: boolean; datasetVersion: string | null; gitSha: string | null; sources: Record<string, string | null> };
  servableModels: { id: string; providerModelId: string | null; pricing: string }[];
  strategies: string[];
  skipped: { strategy: string; reason: string }[];
  temperature: number;
  baseUrl: string;
  node: string;
  notes: string[];
  /** Issue #12: infrastructure errors per run and strategy, re-attempts, pauses and an early stop. */
  infra?: InfraSummary;
  /** v2: what the harness did with an agent reply cut off at max_tokens without tool calls (issue #8). */
  onTruncation?: "end" | "continue";
  /** Issue #14: the holdout's registry status when the run started, and the burned-holdout warning. */
  holdout?: { version: string; status: "sealed" | "burned"; warning?: string };
  /** v2: the agent tool set (issue #10). */
  toolset?: "edit" | "write-only";
  /** Benchmark-client limits (v2): one per-request timeout for every strategy and model. */
  limits?: { requestTimeoutMs: number; clientRetries: number; turnInfraRetries?: number; timeoutsRetried: boolean; slowRequestThresholdMs: number; sessionBudget: string };
}

export function renderReport(meta: ReportMeta, records: RunRecord[], summaries: StrategySummary[], oracle: StrategySummary | null): string {
  const L: string[] = [];
  const tasks = [...new Map(records.map((r) => [r.taskId, r])).values()].sort((a, b) => a.taskId.localeCompare(b.taskId));
  L.push(`# Routy routing benchmark: ${meta.datasetVersion} / ${meta.split}`);
  L.push("");
  L.push(`- Run: ${meta.startedAt} → ${meta.finishedAt}, ${meta.runs} run(s) per task, temperature ${meta.temperature}`);
  if (meta.holdout?.warning) L.push(`- **${meta.holdout.warning}**`);
  else if (meta.holdout) L.push(`- Holdout: the ${meta.holdout.version} holdout was ${meta.holdout.status} when this run started${meta.holdout.status === "sealed" ? "; this run burns it" : ""}.`);
  if (meta.toolset)
    L.push(
      `- Agent tools: \`--toolset ${meta.toolset}\` (${meta.toolset === "edit" ? "write_file plus edit_file for exact-text edits" : "whole-file write_file only, as in the committed 2026-12-07 results"}). Runs with different tool sets are not comparable.`,
    );
  if (meta.onTruncation)
    L.push(
      `- Cut-off replies: \`--on-truncation ${meta.onTruncation}\` (${meta.onTruncation === "continue" ? "the agent is asked to continue; the turn counts against the turn limit" : "the session ends as incomplete_length"}). Runs with different policies are not comparable.`,
    );
  L.push(
    `- Concurrency: ${meta.concurrency ?? 1} session(s) at once${(meta.concurrency ?? 1) > 1 ? " (never two on the same fixed model or of the same routed strategy; the infrastructure-error guard is global)" : ""}`,
  );
  if (meta.limits)
    L.push(
      `- Limits: per-request client timeout ${meta.limits.requestTimeoutMs / 1000} s for every strategy and model (${meta.limits.clientRetries} client retries on 429/network${meta.limits.turnInfraRetries !== undefined ? `, ${meta.limits.turnInfraRetries} same-turn retries on a pre-content 503/504/provider timeout` : ""}; client timeouts ${meta.limits.timeoutsRetried ? "are" : "are not"} retried); requests over ${meta.limits.slowRequestThresholdMs / 1000} s are reported separately; session budget: ${meta.limits.sessionBudget}`,
    );
  L.push(`- Git: \`${meta.gitSha}\`${meta.gitDirty ? " (**working tree had uncommitted config/source changes**)" : " (clean)"}`);
  L.push(`- Tasks: ${tasks.length} (${meta.split}); records: ${records.length}`);
  L.push(`- Config hashes: ${Object.entries(meta.configHashes).map(([k, v]) => `${k}=${v ? v.slice(0, 12) : "absent"}`).join(", ")}`);
  L.push(
    `- Quality scores: ${meta.qualityScores.present ? `benchmark dev scores for dataset ${meta.qualityScores.datasetVersion}, generated at git ${meta.qualityScores.gitSha ?? "?"}` : "none (tier heuristics only)"}`,
  );
  L.push(`- Servable models: ${meta.servableModels.map((m) => `\`${m.id}\` (${m.providerModelId ?? "?"}, pricing ${m.pricing})`).join(", ")}`);
  if (meta.skipped.length) L.push(`- Skipped strategies: ${meta.skipped.map((s) => `\`${s.strategy}\`: ${s.reason}`).join("; ")}`);
  L.push("");
  L.push("## Read this first");
  L.push("");
  for (const n of meta.notes) L.push(`- ${n}`);
  L.push("");
  L.push("## Summary");
  L.push("");
  L.push("| Strategy | Pass rate | Completion | Passed | Failed | Invalid | Incomplete | Error | p50 latency | p95 latency | TTFT p50 | Avg in tok | Avg out tok | Tokens / success | Avg tool calls (agent) | Retries/run |");
  L.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of [...summaries, ...(oracle ? [oracle] : [])]) {
    L.push(
      `| ${s.strategy === "oracle" ? "_oracle (hindsight, fixed best-of)_" : `\`${s.strategy}\``} | ${pct(s.passRate)} | ${pct(s.completionRate)} | ${s.passed} | ${s.failed} | ${s.invalid} | ${s.incomplete} | ${s.error} | ${ms(s.latencyP50Ms)} | ${ms(s.latencyP95Ms)} | ${ms(s.ttftP50Ms)} | ${tokAvg(s.avgInputTokens, s)} | ${tokAvg(s.avgOutputTokens, s)} | ${fmtPartial(s.tokensPerSuccess, !s.tokensPerSuccessPartial)} | ${num(s.avgToolCallsAgentTasks, 1)} | ${s.retryFrequency.toFixed(2)} |`,
    );
  }
  L.push("");
  // Issue #11: say which token figures are incomplete, and give estimates separately.
  const withMissing = summaries.filter((s) => s.tokenEstimates.runsMissingUsage > 0);
  if (withMissing.length) {
    L.push(
      `Token columns are provider-reported only. Where some runs lack provider usage (a request that failed or timed out reports none), the averages cover the runs with any count and say how many runs are complete (\`k/n runs complete\`), and \`≥N\` marks a lower bound. Estimates for the missing requests (${TOKEN_ESTIMATE_METHOD}; not provider counts):`,
    );
    L.push("");
    for (const s of withMissing) {
      const e = s.tokenEstimates;
      L.push(
        `- \`${s.strategy}\`: ${e.runsMissingUsage} run(s), ${e.turnsMissingUsage} request(s) without usage; estimates for them (input / output): ${fmtEstimates(e)}; total incl. estimates ${fmtEstimated(e.totalInput, e)} input / ${fmtEstimated(e.totalOutput, e)} output${e.runsWithoutEstimate ? ` (${e.runsWithoutEstimate} run(s) predate estimates: still lower bounds)` : ""}.`,
      );
    }
    L.push("");
  }
  if (meta.runs > 1) {
    L.push("Pass rate per run (variability):");
    L.push("");
    for (const s of summaries) L.push(`- \`${s.strategy}\`: ${s.passRateByRun.map(pct).join(", ")}${s.passRateStdDev !== null ? ` (sd ${pct(s.passRateStdDev)})` : ""}`);
    L.push("");
  }
  if (meta.infra) L.push(...renderInfraSection(meta.infra));
  L.push("## Cost");
  L.push("");
  L.push("| Strategy | Avg cost | Median cost | Runs with unknown cost | Cost per successful task |");
  L.push("|---|---|---|---|---|");
  for (const s of summaries) L.push(`| \`${s.strategy}\` | ${usd(s.costAvgUsd)} | ${usd(s.costMedianUsd)} | ${s.unknownCostRuns}/${s.runs} | ${s.costPerSuccessUsd !== null ? usd(s.costPerSuccessUsd) : s.costPerSuccessNote} |`);
  L.push("");
  L.push("`Tokens / success` in the summary is a **proxy** (input + output tokens per passed task), not money: token prices differ by model and are unknown here.");
  L.push("");
  const auto = summaries.filter((s) => s.strategy.startsWith("auto:") || s.strategy.startsWith("session:"));
  if (auto.length) {
    L.push("## Routing choices (auto strategies)");
    L.push("");
    for (const s of auto) L.push(`- \`${s.strategy}\` executed: ${Object.entries(s.modelDistribution).map(([m, c]) => `${m} ×${c}`).join(", ") || "–"}${s.fallbacks !== null ? `; fallbacks: ${s.fallbacks}` : ""}`);
    L.push("");
    L.push("| Task | Author category | Routy category / complexity | " + auto.map((s) => `\`${s.strategy}\``).join(" | ") + " |");
    L.push("|---|---|---|" + auto.map(() => "---").join("|") + "|");
    for (const t of tasks) {
      const cells = auto.map((s) => {
        const rs = records.filter((r) => r.strategy === s.strategy && r.taskId === t.taskId);
        return rs.map((r) => `${[...new Set(r.modelPerTurn.filter(Boolean))].join("→") || "–"} (${r.status})`).join("; ");
      });
      L.push(`| ${t.taskId} | ${t.category} | ${t.routedCategory ?? "?"} / ${t.routedComplexity ?? "?"} | ${cells.join(" | ")} |`);
    }
    L.push("");
    const fixed = summaries.filter((s) => s.strategy.startsWith("fixed:"));
    if (fixed.length) {
      L.push("Paired comparison (same task and run): `wins / losses` = tasks the auto strategy passed and the fixed model failed, and vice versa. With 12 tasks, differences of 1–2 are noise.");
      L.push("");
      L.push("| Auto strategy | " + fixed.map((f) => `vs \`${f.strategy.slice(6)}\``).join(" | ") + " |");
      L.push("|---|" + fixed.map(() => "---").join("|") + "|");
      for (const a of auto) {
        const cells = fixed.map((f) => {
          let w = 0;
          let l = 0;
          for (const r of records.filter((x) => x.strategy === a.strategy)) {
            const o = records.find((x) => x.strategy === f.strategy && x.taskId === r.taskId && x.run === r.run);
            if (!o) continue;
            if (r.status === "passed" && o.status !== "passed") w++;
            if (r.status !== "passed" && o.status === "passed") l++;
          }
          return `${w} / ${l}`;
        });
        L.push(`| \`${a.strategy}\` | ${cells.join(" | ")} |`);
      }
      L.push("");
    }
  }
  L.push("## Per-task results");
  L.push("");
  L.push("| Task | Category | " + summaries.map((s) => `\`${s.strategy}\``).join(" | ") + " |");
  L.push("|---|---|" + summaries.map(() => "---").join("|") + "|");
  const icon: Record<RunStatus, string> = { passed: "✅", failed: "❌", invalid: "⚠️ invalid", incomplete: "⏳ incomplete", error: "💥 error" };
  for (const t of tasks) {
    const cells = summaries.map((s) =>
      records
        .filter((r) => r.strategy === s.strategy && r.taskId === t.taskId)
        .map((r) => icon[r.status])
        .join(" "),
    );
    L.push(`| ${t.taskId} | ${t.category} | ${cells.join(" | ")} |`);
  }
  L.push("");
  L.push("## Every non-passing run");
  L.push("");
  const bad = records.filter((r) => r.status !== "passed");
  if (!bad.length) L.push("None.");
  for (const r of bad) {
    const models = [...new Set(r.modelPerTurn.filter(Boolean))].join("→") || "–";
    L.push(`- \`${r.strategy}\` ${r.taskId} run ${r.run}: **${r.status}** (${models}) ${r.errorCode ? `[${r.errorCode}${r.httpStatus ? ` HTTP ${r.httpStatus}` : ""}] ` : ""}${r.detail.replace(/\n/g, " ").slice(0, 240)}`);
  }
  L.push("");
  L.push("## Definitions");
  L.push("");
  L.push("- **passed**: evaluated correct by the task's deterministic evaluator (exact/normalised answer, numeric tolerance, JSON field equality, or `node --test` in a sandbox). No LLM judge.");
  L.push("- **failed**: complete but wrong answer, or tests fail. **invalid**: no evaluable answer (missing `ANSWER:` line, code block or JSON). **incomplete**: truncated (`finish_reason=length`) or the agent hit its turn limit with failing tests. **error**: infrastructure failure after retries (HTTP error, routing refusal, timeout).");
  L.push("- **Completion** = (passed + failed) / runs. **Pass rate** = passed / runs. Failures of every kind stay in the denominators.");
  L.push("- Latency = client-measured wall time for the whole task (summed over agent turns), excluding `error` runs. TTFT = first streamed delta of the first request (reasoning deltas count).");
  L.push("- Retries = client-side retries of one turn: HTTP 429 / network errors, and 503/504/provider timeouts that arrived before any content (the same turn is sent again instead of the session being rerun). Gateway fallbacks are counted separately when routing telemetry is available.");
  L.push("");
  return L.join("\n");
}

/** Average token count, with its coverage when some runs lack provider counts (issue #11). */
function tokAvg(value: number | null, s: Pick<StrategySummary, "runs" | "runsWithCompleteTokens">): string {
  if (value === null) return "–";
  const v = Math.round(value).toString();
  return s.runsWithCompleteTokens < s.runs ? `${v} (${s.runsWithCompleteTokens}/${s.runs} runs complete)` : v;
}
