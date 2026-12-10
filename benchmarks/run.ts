/**
 * Routy routing benchmark runner. Talks to a RUNNING gateway with real provider
 * credentials (live, rate-limited API calls). Never part of `pnpm test`.
 *
 *   pnpm bench --split dev --strategies fixed --write-quality-scores
 *   pnpm bench --split holdout --strategies auto:balanced,auto:research,fixed --runs 2
 *
 * Options:
 *   --split dev|holdout|all        which tasks (default dev)
 *   --strategies a,b,...           fixed | fixed:<model> | auto:<strategy> | session:<strict|adaptive>[/<strategy>]
 *                                  (default fixed,auto:balanced,auto:research). auto:cheapest needs verified
 *                                  prices or declared relativeCost values; without them the gateway
 *                                  refuses it (400 strategy_unavailable).
 *   --dataset v1|v2                task set (default v1). v2 = multi-turn agent tasks: every run is a
 *                                  Routy session (X-Routy-Session-ID); auto:* runs send session_affinity
 *                                  "disabled" (request-level routing), session:* runs use affinity.
 *   --order blocks|interleaved     run order (default: blocks for v1, interleaved for v2). interleaved =
 *                                  for each run and task, every strategy in a seeded shuffle.
 *   --seed N                       shuffle seed for --order interleaved (default 20261206)
 *   --merge                        with --write-quality-scores: merge into the existing file per dataset
 *   --tasks id,id                  subset of task ids (debugging only; reported)
 *   --runs N                       repetitions per (strategy, task) (default 1)
 *   --pause-ms N                   pause between strategy blocks (default 30000: model health cooldown)
 *   --timeout-ms N                 per-request client timeout, same for every strategy and model (default 600000;
 *                                  the v2 dev run of 2026-12-07 used 300000). Timeouts are not retried.
 *   --write-quality-scores         dev split only: write config/quality-scores.json from fixed runs
 *   --concurrency N                sessions run at once (default 1, comparable with earlier runs). Never two at
 *                                  once on the same fixed model, nor two of the same routed strategy; the
 *                                  infrastructure-error guard stays global. Recorded in results.json and the report.
 *   --turn-infra-retries N         send the same turn again (backoff 10 s, 20 s, ...) after a 503/504 or provider
 *                                  timeout that arrived before any content, up to N times (default 2) before the
 *                                  session ends in an infrastructure error
 *   --infra-retries N              re-attempt a session that ended in an infrastructure error N more times at the
 *                                  end of the run (default 1); only its latest attempt is scored
 *   --infra-retry-cooldown-ms MS   wait before each re-attempt round (default 300000)
 *   --infra-pause-after N          pause after N consecutive infrastructure errors (default 3; 0 = never)
 *   --infra-pause-ms MS            length of such a pause (default 600000)
 *   --infra-max-pause-ms MS        stop cleanly (exit code 3) once pauses would exceed this (default 3600000);
 *                                  continue the run later with --resume
 *   --resume <dir>                 continue a previous run directory (sessions whose latest attempt was scored are kept,
 *                                  errored ones run again as a new attempt;
 *                                  it must use the same --on-truncation policy and --toolset)
 *   --toolset edit|write-only      v2 agent tools: edit (default) adds edit_file (exact-text edits); write-only is the
 *                                  committed results' tool set (whole-file write_file). v1 keeps its own tools.
 *   --on-truncation continue|end   v2 agent replies cut off at max_tokens without tool calls: ask the agent
 *                                  to continue (default) or end the session (strict; reproduces the
 *                                  committed 2026-12-07 holdout)
 *   --artifacts all|failed|none    save each session's transcript and final workspace under <dir>/sessions/
 *                                  (gitignored; default all). failed = every session that did not pass.
 *   --allow-dirty                  allow a holdout run with uncommitted config/source changes
 *   --allow-tier-quality           allow holdout auto runs without benchmark quality scores loaded
 *   --allow-burned-holdout         run a holdout the registry (benchmarks/tasks/holdouts.json) marks as burned; the
 *                                  report then says it is not an unbiased estimate. A sealed holdout is burned
 *                                  by the run that uses it (see docs/SPLIT_HYGIENE.md)
 *   --allow-toolset-mismatch       allow a v2 holdout run whose --toolset differs from the one that produced
 *                                  the quality scores (recorded per dataset in `toolsets`)
 *
 * Env (read from .env via --env-file): ROUTY_API_KEY (required), ROUTY_ADMIN_API_KEY,
 * ROUTY_BASE_URL (default http://127.0.0.1:$PORT), DATABASE_URL (optional enrichment).
 * Keys are never printed or written to results.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AGENT_SYSTEM_PROMPT, AGENT_TOOLS, DEFAULT_TOOLSET, DEFAULT_TRUNCATION_POLICY, runAgent, TOOLSETS, v2Toolset, type Toolset, type TruncationPolicy } from "./lib/agent.js";
import { RoutyClient } from "./lib/client.js";
import { evaluateAgentWorkspace, evaluateChat , type EvalResult } from "./lib/evaluate.js";
import { oracleRecords, renderReport, summarize, type ReportMeta, type RunRecord } from "./lib/report.js";
import { redactLocalPaths } from "./lib/redact.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, mulberry32, renderSessionReport, sessionIdFor, sessionSummary, SLOW_REQUEST_MS, slowTurnsOf, qualityToolsetConflict, toolsetConflict, truncationPolicyConflict } from "./lib/report-v2.js";
import { burnHoldout, checkHoldoutRun, loadRegistry, saveRegistry } from "./lib/holdouts.js";
import { phaseOutcomes } from "./lib/phases.js";
import { DEFAULT_INFRA_POLICY, fmtDuration, runPlan, summarizeInfra, type InfraPolicy } from "./lib/infra-policy.js";
import { createWorkspace } from "./lib/sandbox.js";
import { estimateMissingUsage, sumEstimates } from "./lib/token-estimate.js";
import { artifactFileName, shouldSaveArtifact, workspaceDiff, writeSessionArtifact, type ArtifactsMode, type SessionArtifact } from "./lib/session-artifacts.js";
import { benchArgv } from "./lib/cli-args.js";
import { BENCH_ROOT, loadManifest, loadTasks, type BenchTask } from "./lib/tasks.js";

const REPO = resolve(BENCH_ROOT, "..");
const TEMPERATURE = 0;

// Unknown flags and stray arguments are errors (parseArgs strict mode): a mistyped or
// unread flag must stop the run, not fall back to defaults.
const { values: args } = parseArgs({
  args: benchArgv(),
  options: {
    split: { type: "string", default: "dev" },
    strategies: { type: "string", default: "fixed,auto:balanced,auto:research" },
    tasks: { type: "string" },
    runs: { type: "string", default: "1" },
    "pause-ms": { type: "string", default: "30000" },
    // H-21: turn-level retry of pre-content transient failures (lib/client.ts).
    "turn-infra-retries": { type: "string", default: "2" },
    // H-20: sessions run at once.
    concurrency: { type: "string", default: "1" },
    // Issue #12: infrastructure-error policy (see lib/infra-policy.ts).
    "infra-retries": { type: "string", default: String(DEFAULT_INFRA_POLICY.retries) },
    "infra-retry-cooldown-ms": { type: "string", default: String(DEFAULT_INFRA_POLICY.retryCooldownMs) },
    "infra-pause-after": { type: "string", default: String(DEFAULT_INFRA_POLICY.pauseAfter) },
    "infra-pause-ms": { type: "string", default: String(DEFAULT_INFRA_POLICY.pauseMs) },
    "infra-max-pause-ms": { type: "string", default: String(DEFAULT_INFRA_POLICY.maxPauseMs) },
    "timeout-ms": { type: "string", default: String(DEFAULT_REQUEST_TIMEOUT_MS) },
    "write-quality-scores": { type: "boolean", default: false },
    resume: { type: "string" },
    "allow-dirty": { type: "boolean", default: false },
    "allow-tier-quality": { type: "boolean", default: false },
    // Issue #14: run a holdout the registry marks as burned (the report says it is biased).
    "allow-burned-holdout": { type: "boolean", default: false },
    "allow-toolset-mismatch": { type: "boolean", default: false },
    dataset: { type: "string", default: "v1" },
    order: { type: "string" },
    seed: { type: "string", default: "20261206" },
    merge: { type: "boolean", default: false },
    // continue (default) | end (the committed 2026-12-07 v2 holdout's rule): see AgentOptions.onTruncation.
    "on-truncation": { type: "string", default: DEFAULT_TRUNCATION_POLICY },
    artifacts: { type: "string", default: "all" },
    // v2 agent tool set: edit (default) | write-only (the committed results' tool set). See lib/agent.ts.
    toolset: { type: "string" },
  },
  allowPositionals: false,
});

const apiKey = process.env["ROUTY_API_KEY"];
if (!apiKey) {
  console.error("ROUTY_API_KEY is not set (run via `pnpm bench`, which loads .env).");
  process.exit(1);
}
const adminKey = process.env["ROUTY_ADMIN_API_KEY"] ?? apiKey;
const baseUrl = (process.env["ROUTY_BASE_URL"] ?? `http://127.0.0.1:${process.env["PORT"] ?? 4000}`).replace(/\/+$/, "");
const runs = Math.max(1, Number(args.runs));
const pauseMs = Math.max(0, Number(args["pause-ms"]));
const intFlag = (name: string, min: number, max: number): number => {
  const v = Number(args[name as keyof typeof args]);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`--${name} must be an integer between ${min} and ${max}`);
  return v;
};
const concurrency = intFlag("concurrency", 1, 16);
const infraPolicy: InfraPolicy = {
  retries: intFlag("infra-retries", 0, 5),
  retryCooldownMs: intFlag("infra-retry-cooldown-ms", 0, 3_600_000),
  pauseAfter: intFlag("infra-pause-after", 0, 1_000),
  pauseMs: intFlag("infra-pause-ms", 0, 3_600_000),
  maxPauseMs: intFlag("infra-max-pause-ms", 0, 24 * 3_600_000),
};
const split = args.split as "dev" | "holdout" | "all";
if (!["dev", "holdout", "all"].includes(split)) throw new Error("--split must be dev, holdout or all");
if (args["write-quality-scores"] && split !== "dev") throw new Error("--write-quality-scores only works on the dev split (never tune on holdout)");

const V2 = args.dataset !== "v1";
const order = (args.order ?? (V2 ? "interleaved" : "blocks")) as "blocks" | "interleaved";
if (!["blocks", "interleaved"].includes(order)) throw new Error("--order must be blocks or interleaved");
// Issue #10: v2 defaults to the tool set with edit_file. v1 is frozen with its original tools.
if (args.toolset !== undefined && !TOOLSETS.includes(args.toolset as Toolset)) throw new Error(`--toolset must be one of ${TOOLSETS.join(", ")}`);
if (!V2 && args.toolset !== undefined && args.toolset !== "write-only") throw new Error("--toolset applies to dataset v2 only: v1 keeps its original agent tools");
const toolset: Toolset = V2 ? ((args.toolset as Toolset | undefined) ?? DEFAULT_TOOLSET) : "write-only";
const tools = V2 ? v2Toolset(toolset).tools : AGENT_TOOLS;
const agentSystem = V2 ? v2Toolset(toolset).system : AGENT_SYSTEM_PROMPT;

const onTruncation = args["on-truncation"] as TruncationPolicy;
if (!["end", "continue"].includes(onTruncation)) throw new Error("--on-truncation must be end or continue");
const artifactsMode = args.artifacts as ArtifactsMode;
if (!["all", "failed", "none"].includes(artifactsMode)) throw new Error("--artifacts must be all, failed or none");

const requestTimeoutMs = Number(args["timeout-ms"]);
if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) throw new Error("--timeout-ms must be a positive number of milliseconds");
const CLIENT_RETRIES = 4;
const TURN_INFRA_RETRIES = intFlag("turn-infra-retries", 0, 5);
const client = new RoutyClient({ baseUrl, apiKey, timeoutMs: requestTimeoutMs, maxRetries: CLIENT_RETRIES, maxInfraRetries: TURN_INFRA_RETRIES });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const git = (...a: string[]) => {
  try {
    return execFileSync("git", a, { cwd: REPO, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
const sha256 = (p: string) => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null);

interface ModelsList {
  data: { id: string; routy?: { routing?: boolean; pricing: { input_per_million_tokens: number; output_per_million_tokens: number } | null } }[];
}
interface RoutingModels {
  data: { id: string; servable: boolean; quality: { overall: { source: string } | null; benchmark_dataset: string | null; benchmark_toolsets?: Record<string, string> | null } }[];
}

async function main() {
  const health = await fetch(`${baseUrl}/health`).catch(() => null);
  if (!health?.ok) throw new Error(`Routy is not reachable at ${baseUrl}`);

  const manifest = loadManifest(args.dataset);
  let tasks = loadTasks(args.dataset).filter((t) => split === "all" || t.split === split);
  if (args.tasks) {
    const want = new Set(args.tasks.split(","));
    tasks = tasks.filter((t) => want.has(t.id));
  }
  if (!tasks.length) throw new Error("no tasks selected");

  const models = await client.get<ModelsList>("/v1/models");
  const servable = models.data.filter((m) => !m.routy?.routing);
  const pricing = new Map(servable.map((m) => [m.id, m.routy?.pricing ?? null]));
  const strategiesAvail = await client
    .get<{ data: { name: string; available?: boolean }[]; client_selectable: string[] }>("/v1/routing/strategies")
    .catch(() => ({ data: [], client_selectable: [] as string[] }));
  const registered = new Set(strategiesAvail.data.filter((s) => s.available !== false).map((s) => s.name));
  const availableStrategies = new Set(strategiesAvail.client_selectable.filter((s) => registered.has(s)));
  const routingModels = await client.get<RoutingModels>("/v1/routing/models").catch(() => ({ data: [] }) as RoutingModels);

  // Expand strategy list.
  const skipped: { strategy: string; reason: string }[] = [];
  let strategies: string[] = [];
  for (const s of args.strategies.split(",").map((x) => x.trim()).filter(Boolean)) {
    if (s === "fixed") strategies.push(...servable.map((m) => `fixed:${m.id}`));
    else if (s.startsWith("fixed:")) {
      if (pricing.has(s.slice(6))) strategies.push(s);
      else skipped.push({ strategy: s, reason: "model not servable" });
    } else if (s.startsWith("session:")) {
      const [aff, strat = "balanced"] = s.slice(8).split("/");
      if (!["strict", "adaptive"].includes(aff!)) throw new Error(`unknown session affinity in ${s} (strict|adaptive)`);
      if (!V2) skipped.push({ strategy: s, reason: "session strategies need a multi-turn dataset (--dataset v2)" });
      else if (availableStrategies.has(strat)) strategies.push(`session:${aff}/${strat}`);
      else skipped.push({ strategy: s, reason: "strategy not registered or not client-selectable on this gateway" });
    } else if (s.startsWith("auto:")) {
      const name = s.slice(5);
      if (availableStrategies.has(name)) strategies.push(s);
      else
        skipped.push({
          strategy: s,
          reason: !registered.has(name) && name === "research" ? "research predictor not configured (see docs/RESEARCH_MODEL_INTEGRATION.md)" : "strategy not registered or not client-selectable on this gateway",
        });
    } else throw new Error(`unknown strategy ${s}`);
  }
  strategies = [...new Set(strategies)];
  // Holdout (block order): run routed strategies BEFORE fixed ones so fixed-model traffic (429s, stats) cannot steer them.
  if (split !== "dev" && order === "blocks") strategies.sort((a, b) => Number(a.startsWith("fixed:")) - Number(b.startsWith("fixed:")));

  // Holdout discipline.
  const dirty = git("status", "--porcelain", "--", "config", "src", "benchmarks/tasks", "benchmarks/lib", "benchmarks/run.ts") !== "";
  if (split !== "dev" && dirty && !args["allow-dirty"]) throw new Error("holdout runs require committed config/source (commit first, or --allow-dirty and it will be reported)");
  const qualityPath = resolve(REPO, process.env["QUALITY_SCORES_PATH"] ?? "config/quality-scores.json");
  const qualityFile = existsSync(qualityPath)
    ? (JSON.parse(readFileSync(qualityPath, "utf8")) as { datasetVersion?: string; gitSha?: string })
    : null;
  const loadedDataset = routingModels.data.find((m) => m.quality.benchmark_dataset)?.quality.benchmark_dataset ?? null;
  const loadedVersions = (loadedDataset ?? "").split("+");
  // A holdout-only dataset (v4) is scored by its dev counterpart's quality scores (v2).
  const scoresFor = manifest.devCounterpart ?? manifest.version;
  if (split !== "dev" && strategies.some((s) => !s.startsWith("fixed:")) && !loadedVersions.includes(scoresFor) && !args["allow-tier-quality"]) {
    throw new Error(`the gateway has not loaded benchmark quality scores for ${scoresFor} (restart Routy after --write-quality-scores, or pass --allow-tier-quality)`);
  }
  // v2 quality scores depend on the agent tool set: routing must not be tuned on one and measured on the other.
  // Checked against the scores the gateway loaded, not the file on disk (it may be newer, or another file).
  const loadedToolsets = routingModels.data.find((m) => m.quality.benchmark_dataset)?.quality.benchmark_toolsets ?? undefined;
  const scoredToolset = V2
    ? qualityToolsetConflict(loadedDataset ? { datasetVersion: loadedDataset, ...(loadedToolsets ? { toolsets: loadedToolsets } : {}) } : null, scoresFor, toolset)
    : null;
  if (scoredToolset && split !== "dev" && strategies.some((s) => !s.startsWith("fixed:")) && !args["allow-toolset-mismatch"]) {
    throw new Error(
      `the quality scores the gateway loaded for ${manifest.version} came from --toolset ${scoredToolset} runs, but this run uses --toolset ${toolset} (regenerate them on dev with --toolset ${toolset} and restart Routy, or pass --allow-toolset-mismatch)`,
    );
  }

  // Output directory (resume or new).
  const outDir = args.resume ? resolve(args.resume) : join(BENCH_ROOT, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-${split}`);
  // Issue #14: a holdout may only be run while sealed (unchanged since sealing, never run), or explicitly
  // as a burned holdout; resuming the run that burned it is allowed.
  const runDirRel = relative(REPO, outDir).replace(/\\/g, "/");
  // Gated on the tasks actually selected, not on --split: "--split all --tasks <dev ids>" runs no holdout task.
  const runsHoldout = tasks.some((t) => t.split === "holdout");
  const holdout = runsHoldout ? checkHoldoutRun(manifest.version, { registry: loadRegistry(), runDir: runDirRel, allowBurned: args["allow-burned-holdout"] }) : null;
  if (holdout?.warning) console.warn(`\n${holdout.warning}\n`);
  mkdirSync(outDir, { recursive: true });
  // Results are seen as each session finishes (console, runs.jsonl), so the run is recorded before the
  // first one: an interrupted run, or a second run started meanwhile, cannot pass as a first run.
  if (holdout && !holdout.continuing) {
    saveRegistry(burnHoldout(loadRegistry(), manifest.version, { dir: runDirRel, date: new Date().toISOString().slice(0, 10), gitSha: git("rev-parse", "HEAD") }));
    console.log(
      holdout.status === "sealed"
        ? `The ${manifest.version} holdout is now BURNED (benchmarks/tasks/holdouts.json records this run). Commit the registry with the results; do not tune on them.`
        : `Recorded this run on the burned ${manifest.version} holdout in benchmarks/tasks/holdouts.json.`,
    );
  }
  const jsonl = join(outDir, "runs.jsonl");
  const previous: RunRecord[] = existsSync(jsonl)
    ? readFileSync(jsonl, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as RunRecord)
    : [];
  // One truncation policy per result directory: a resumed run must not mix "end" and "continue".
  // Records without the field predate it and used "end", the default at the time.
  // Report every conflict at once, so fixing one flag does not just reveal the next.
  const conflict = V2 ? [truncationPolicyConflict(previous, onTruncation), toolsetConflict(previous, toolset)].filter(Boolean).join("; ") || null : null;
  if (conflict) throw new Error(`--resume ${outDir}: ${conflict}`);
  // The latest previous attempt per session (runs.jsonl is append-only, so the last line wins).
  const priorLatest = new Map(previous.map((r) => [`${r.strategy}|${r.taskId}|${r.run}`, r]));
  // Attempts per key (a resumed, previously errored run gets a NEW session id: no inherited anchor or failure streak).
  const attempts = new Map<string, number>();
  for (const r of previous) attempts.set(`${r.strategy}|${r.taskId}|${r.run}`, (attempts.get(`${r.strategy}|${r.taskId}|${r.run}`) ?? 0) + 1);
  const runTag = createHash("sha256").update(outDir).digest("hex").slice(0, 8);

  // Routy's own classification of each task (dry run, no inference).
  const classification = new Map<string, { category: string; complexity: string }>();
  for (const t of tasks) {
    const res = await client
      .postJson<{ decision?: { taskCategory: string; complexity: string } }>("/v1/routing/explain", { model: "auto", messages: firstMessages(t), ...(t.kind === "agent" ? { tools } : {}) }, adminKey)
      .catch(() => null);
    if (res?.json.decision) classification.set(t.id, { category: res.json.decision.taskCategory, complexity: res.json.decision.complexity });
  }
  const hist: Record<string, number> = {};
  for (const t of tasks) {
    const c = classification.get(t.id)?.category ?? "?";
    hist[c] = (hist[c] ?? 0) + 1;
  }
  console.log(`Routy classification of selected tasks: ${Object.entries(hist).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  console.log(`Strategies: ${strategies.join(", ")}${skipped.length ? `  (skipped: ${skipped.map((s) => s.strategy).join(", ")})` : ""}`);
  console.log(`Output: ${outDir}`);

  // Preflight: every routed request shape must be accepted (a config mistake must not become N "infra errors").
  for (const strategy of strategies.filter((x) => !x.startsWith("fixed:"))) {
    const { routing } = requestBase(strategy) as { routing: Record<string, unknown> };
    const res = await client.postJson<{ error?: { message?: string } }>("/v1/routing/explain", { model: "auto", messages: [{ role: "user", content: "ping" }], routing }, adminKey);
    if (res.status >= 400 && res.status < 500) throw new Error(`preflight: gateway rejected ${strategy} (HTTP ${res.status}: ${res.json.error?.message ?? ""})`);
  }

  // Run plan.
  type Job = { strategy: string; task: BenchTask; run: number; key: string };
  const job = (strategy: string, task: BenchTask, run: number): Job => ({ strategy, task, run, key: `${strategy}|${task.id}|${run}` });
  const jobs: Job[] = [];
  if (order === "blocks") {
    for (const strategy of strategies) for (let run = 1; run <= runs; run++) for (const task of tasks) jobs.push(job(strategy, task, run));
  } else {
    const rand = mulberry32(Number(args.seed));
    for (let run = 1; run <= runs; run++)
      for (const task of tasks) {
        const shuffled = [...strategies];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
        }
        for (const strategy of shuffled) jobs.push(job(strategy, task, run));
      }
  }

  const startedAt = new Date().toISOString();
  let prevStrategy: string | null = null;
  // One attempt of one session: run, persist, log. The infra-error policy decides what runs when.
  const runAttempt = async ({ strategy, task, run, key }: Job, attempt: number): Promise<RunRecord> => {
    attempts.set(key, attempt);
    const sessionId = V2 ? sessionIdFor(runTag, strategy, task.id, run, attempt) : null;
    const one = await runOne(strategy, task, run, classification.get(task.id), pricing, sessionId);
    const rec: RunRecord = { ...redactRecord(one.rec), attempt };
    if (shouldSaveArtifact(artifactsMode, rec.status)) {
      try {
        rec.artifact = writeSessionArtifact(outDir, artifactFileName(strategy, task.id, run, attempt), { ...one.artifact, record: rec });
      } catch (err) {
        console.warn(`  could not save the session artifact: ${(err as Error).message}`);
      }
    }
    appendFileSync(jsonl, JSON.stringify(rec) + "\n");
    const models = [...new Set(rec.modelPerTurn.filter(Boolean))].join("→") || "–";
    console.log(
      `[${strategy}] ${task.id} run ${run}${attempt > 1 ? ` (attempt ${attempt})` : ""}: ${rec.status}${rec.failureKind ? `/${rec.failureKind}` : ""} (${models}, ${((rec.wallMs ?? rec.latencyMs) / 1000).toFixed(1)} s, ${rec.turns} turns${rec.retries ? `, ${rec.retries} retries${rec.infraRetries ? ` (${rec.infraRetries} turn infra)` : ""}` : ""}) ${rec.status === "passed" ? "" : rec.detail.slice(0, 100)}`,
    );
    return rec;
  };
  const plan = await runPlan(jobs, {
    prior: priorLatest,
    nextAttempt: (key) => (attempts.get(key) ?? 0) + 1,
    run: runAttempt,
    beforeJob: async ({ strategy }) => {
      // The pause between strategy blocks only means something when blocks run one after another.
      if (concurrency === 1 && order === "blocks" && prevStrategy !== null && prevStrategy !== strategy && pauseMs > 0) await sleep(pauseMs);
      prevStrategy = strategy;
    },
    concurrency,
    // Never two sessions at once on the same fixed model, nor two of the same routed strategy: a
    // fixed strategy's lane is its model; a routed strategy's model is only known per turn, so it
    // gets a lane of its own. A routed session can still land on a model a fixed one is using.
    lane: ({ strategy }) => (strategy.startsWith("fixed:") ? `model:${strategy.slice(6)}` : `strategy:${strategy}`),
    policy: infraPolicy,
    sleep,
    log: (msg) => console.log(`[infra] ${msg}`),
  });
  // Scored records: each session's latest attempt, in plan order (sessions not reached are absent).
  const records: RunRecord[] = jobs.flatMap((j) => (plan.latest.has(j.key) ? [plan.latest.get(j.key)!] : []));
  const planKeys = new Set(jobs.map((j) => j.key));
  const infra = summarizeInfra(
    [...previous.filter((r) => planKeys.has(`${r.strategy}|${r.taskId}|${r.run}`)), ...plan.ran],
    records.filter((r) => r.failureKind !== "eval_error"),
    { policy: infraPolicy, pauses: plan.pauses, stopped: plan.stopped },
  );

  await enrichFromDatabase(records);

  const agentIds = new Set(tasks.filter((t) => t.kind === "agent").map((t) => t.id));
  // Evaluator faults say nothing about the model: excluded from every denominator, listed in the report.
  const scored = records.filter((r) => r.failureKind !== "eval_error");
  const summaries = strategies.map((s) => summarize(s, scored.filter((r) => r.strategy === s), agentIds));
  const fixedCount = strategies.filter((s) => s.startsWith("fixed:")).length;
  const oracle = fixedCount > 1 ? summarize("oracle", oracleRecords(scored), agentIds) : null;

  const qualitySources: Record<string, string | null> = {};
  for (const m of routingModels.data) if (m.servable) qualitySources[m.id] = m.quality.overall?.source ?? null;
  const gitSha = git("rev-parse", "HEAD");
  const notes = buildNotes(tasks, classification, summaries, servable.length, pricing, skipped, runs, split, loadedDataset);
  if (V2) {
    notes.push(
      order === "interleaved"
        ? `Run order: interleaved (seed ${args.seed}): for each run and task, all strategies in a seeded shuffle. This spreads time-of-day latency drift and stats refreshes across strategies, but fixed-model traffic now runs alongside routed traffic and feeds the gateway's rolling latency/health statistics.`
        : "Run order: strategy blocks.",
      onTruncation === "continue"
        ? "Cut-off replies (finish_reason=length, no tool calls) do NOT end a session (--on-truncation continue, the default): the agent is asked to continue, as an interactive agent client would, and the turn counts against the turn limit. Not comparable with runs that used --on-truncation end, such as the committed 2026-12-07 v2 holdout."
        : "A reply cut off at max_tokens with no tool calls ends the session as incomplete_length (--on-truncation end, the strict rule of the committed 2026-12-07 v2 holdout). Gateway recovery after a cut-off cannot show up under this rule.",
      toolset === "edit"
        ? "Agent tools: --toolset edit (the default): write_file plus edit_file, which replaces one exact piece of text that must occur exactly once. Not comparable with runs that used --toolset write-only, such as the committed 2026-12-07 results."
        : "Agent tools: --toolset write-only: files can only be changed by rewriting them whole with write_file (the committed 2026-12-07 results' tool set).",
      "Every v2 run is its own Routy session (fresh X-Routy-Session-ID per strategy, task, run and attempt). auto:* runs send session_affinity=disabled, i.e. request-level routing on every turn; session:* runs use affinity. The primary comparison (fixed before any run) is session:adaptive and session:strict, each paired against auto:balanced.",
    );
  }
  notes.push(
    artifactsMode === "none"
      ? "Session transcripts and workspaces were not saved (--artifacts none)."
      : `Session transcripts and final workspaces are in \`sessions/\` (--artifacts ${artifactsMode}; not committed to git; local paths redacted). Read one with \`pnpm bench:show <file>\`.`,
  );
  const meta: ReportMeta = {
    datasetVersion: manifest.version,
    split: args.tasks ? `${split} (subset: ${tasks.map((t) => t.id).join(", ")})` : split,
    runs,
    concurrency,
    startedAt,
    finishedAt: new Date().toISOString(),
    gitSha,
    gitDirty: dirty,
    configHashes: {
      "routing.json": sha256(join(REPO, "config/routing.json")),
      "models.json": sha256(join(REPO, "config/models.json")),
      "quality-scores.json": sha256(qualityPath),
      dataset: createHash("sha256").update(JSON.stringify(tasks.map((t) => [t.id, t.renderedPrompt, t.evaluator]))).digest("hex"),
    },
    qualityScores: { present: loadedDataset !== null, datasetVersion: loadedDataset, gitSha: qualityFile?.gitSha ?? null, sources: qualitySources },
    servableModels: servable.map((m) => ({ id: m.id, providerModelId: providerModelId(m.id), pricing: m.routy?.pricing ? "known" : "unknown" })),
    strategies,
    skipped,
    temperature: TEMPERATURE,
    baseUrl,
    node: process.version,
    notes,
    ...(V2 ? { onTruncation, toolset } : {}),
    ...(holdout ? { holdout: { version: manifest.version, status: holdout.status, ...(holdout.warning ? { warning: holdout.warning } : {}) } } : {}),
    infra,
    limits: {
      requestTimeoutMs,
      clientRetries: CLIENT_RETRIES,
      turnInfraRetries: TURN_INFRA_RETRIES,
      timeoutsRetried: false,
      slowRequestThresholdMs: SLOW_REQUEST_MS,
      sessionBudget: "each task's timeoutMs, checked before every turn and before each same-turn infra retry (a session can exceed it by at most the request in flight)",
    },
  };
  writeFileSync(join(outDir, "results.json"), JSON.stringify({ meta, summaries, oracle, records }, null, 2));
  const sessionPart = V2 ? renderSessionReport(records, strategies, tasks) : "";
  writeFileSync(join(outDir, "report.md"), renderReport(meta, scored, summaries, oracle) + sessionPart);
  if (V2) writeFileSync(join(outDir, "sessions.json"), JSON.stringify(strategies.map((st) => sessionSummary(st, records.filter((r) => r.strategy === st))), null, 2));
  console.log(`\nWrote ${join(outDir, "report.md")}`);
  for (const s of summaries) console.log(`  ${s.strategy.padEnd(34)} pass ${(s.passRate * 100).toFixed(1)}%  p95 ${s.latencyP95Ms ? (s.latencyP95Ms / 1000).toFixed(1) : "–"} s  errors ${s.error}`);
  if (oracle) console.log(`  ${"oracle (hindsight)".padEnd(34)} pass ${(oracle.passRate * 100).toFixed(1)}%`);

  if (plan.stopped) {
    console.log(
      `\nThe run STOPPED EARLY: infrastructure errors outlasted ${fmtDuration(infraPolicy.maxPauseMs)} of pauses (${plan.stopped.notRun} session(s) not run, ${plan.stopped.pendingRetries} with an infrastructure error). Continue it later with:\n  pnpm bench <same flags> --resume ${outDir}`,
    );
    if (args["write-quality-scores"]) console.log("Quality scores were NOT written: the run is incomplete.");
    process.exitCode = 3;
    return;
  }
  if (args["write-quality-scores"]) writeQualityScores(scored, manifest.version, gitSha, qualityPath, args.merge, V2 ? toolset : null);
}

/** Stored and published text must not carry local paths (they include the OS user name). Grading is unaffected. */
function redactRecord(rec: RunRecord): RunRecord {
  return {
    ...rec,
    detail: redactLocalPaths(rec.detail),
    ...(rec.testOutputTail !== undefined ? { testOutputTail: redactLocalPaths(rec.testOutputTail) } : {}),
  };
}

function firstMessages(t: BenchTask) {
  return [
    ...(t.kind === "agent" ? [{ role: "system", content: t.system ?? agentSystem }] : t.system ? [{ role: "system", content: t.system }] : []),
    { role: "user", content: t.renderedPrompt },
  ];
}

function requestBase(strategy: string): Record<string, unknown> {
  if (strategy.startsWith("fixed:")) return { model: strategy.slice(6), temperature: TEMPERATURE };
  if (strategy.startsWith("session:")) {
    const [aff, strat] = strategy.slice(8).split("/");
    return { model: "auto", temperature: TEMPERATURE, routing: { strategy: strat, session_affinity: aff } };
  }
  // v2: request-level baseline even though the run carries a session id.
  return { model: "auto", temperature: TEMPERATURE, routing: { strategy: strategy.slice(5), ...(V2 ? { session_affinity: "disabled" } : {}) } };
}

function costOf(model: string | null, inTok: number | null, outTok: number | null, pricing: Map<string, { input_per_million_tokens: number; output_per_million_tokens: number } | null>) {
  const p = model ? pricing.get(model) : null;
  if (!p || inTok === null || outTok === null) return null;
  return (inTok / 1e6) * p.input_per_million_tokens + (outTok / 1e6) * p.output_per_million_tokens;
}

async function runOne(
  strategy: string,
  task: BenchTask,
  run: number,
  cls: { category: string; complexity: string } | undefined,
  pricing: Map<string, { input_per_million_tokens: number; output_per_million_tokens: number } | null>,
  sessionId: string | null = null,
): Promise<{ rec: RunRecord; artifact: SessionArtifact }> {
  const base = requestBase(strategy);
  const request = { base, maxTokens: task.maxTokens, ...(task.kind === "agent" ? { onTruncation, ...(V2 ? { toolset } : {}) } : {}) };
  const artifact = (transcript: SessionArtifact["transcript"], workspace: SessionArtifact["workspace"], evaluation: SessionArtifact["evaluation"]): SessionArtifact => ({
    version: 1,
    record: null,
    request,
    transcript,
    workspace,
    evaluation,
  });
  const startedAt = new Date().toISOString();
  const common = {
    strategy,
    taskId: task.id,
    split: task.split,
    category: task.category,
    routedCategory: cls?.category ?? null,
    routedComplexity: cls?.complexity ?? null,
    run,
    startedAt,
    ...(task.taskType ? { taskType: task.taskType, complexity: task.complexity ?? null } : {}),
    ...(sessionId ? { sessionId } : {}),
  };

  if (task.kind === "chat") {
    const messages = firstMessages(task);
    const r = await client.chat({ ...base, messages, max_tokens: task.maxTokens });
    const estimatedTokens = sumEstimates([estimateMissingUsage(r, messages)]);
    const inTok = r.usage?.prompt_tokens ?? null;
    const outTok = r.usage?.completion_tokens ?? null;
    const cost = costOf(r.executedModel, inTok, outTok, pricing);
    const shared = {
      ...common,
      modelPerTurn: [r.executedModel],
      decisionIds: r.decisionId ? [r.decisionId] : [],
      requestIds: r.requestId ? [r.requestId] : [],
      turns: 1,
      toolCalls: 0,
      retries: r.retries,
      ttftMs: r.ttftMs,
      latencyMs: r.latencyMs,
      inputTokens: inTok,
      outputTokens: outTok,
      reasoningTokens: r.usage?.reasoning_tokens ?? null,
      ...(estimatedTokens ? { estimatedTokens } : {}),
      costUsd: cost,
      costKnown: cost !== null,
      finishReason: r.finishReason,
    };
    const transcript: SessionArtifact["transcript"] = [
      ...firstMessages(task).map((m) => ({ role: m.role as "system" | "user", content: m.content })),
      r.ok
        ? {
            role: "assistant" as const,
            turn: 1,
            content: r.content,
            reasoning: r.reasoning,
            tool_calls: [],
            finishReason: r.finishReason,
            model: r.executedModel,
            provider: r.provider,
            sessionAction: r.sessionAction,
            requestId: r.requestId,
            decisionId: r.decisionId,
            latencyMs: r.latencyMs,
            ttftMs: r.ttftMs,
            usage: { prompt: inTok, completion: outTok, reasoning: r.usage?.reasoning_tokens ?? null },
            retries: r.retries,
          }
        : { role: "error" as const, turn: 1, code: r.errorCode ?? "error", message: r.errorMessage ?? "", httpStatus: r.httpStatus, model: r.executedModel, requestId: r.requestId, retries: r.retries },
    ];
    if (!r.ok) return { rec: { ...shared, status: "error", detail: `${r.errorCode}: ${r.errorMessage ?? ""}`, errorCode: r.errorCode ?? "error", httpStatus: r.httpStatus }, artifact: artifact(transcript, null, null) };
    if (r.finishReason === "length") return { rec: { ...shared, status: "incomplete", detail: `truncated at max_tokens=${task.maxTokens}` }, artifact: artifact(transcript, null, null) };
    const ev = await evaluateChat(task, r.content);
    return {
      rec: { ...shared, status: ev.status, detail: ev.detail, ...(ev.testOutput && ev.status !== "passed" ? { testOutputTail: ev.testOutput.slice(-1500) } : {}) },
      artifact: artifact(transcript, null, { status: ev.status, detail: ev.detail, ...(ev.testOutput ? { testOutput: ev.testOutput } : {}) }),
    };
  }

  const ws = createWorkspace(join(task.dir, "workspace"));
  try {
    const out = await runAgent(client, task, ws.dir, base, { tools, system: agentSystem, onTruncation, ...(sessionId ? { headers: { "x-routy-session-id": sessionId } } : {}) });
    // Sum the turns that reported usage (a failed or timed-out request reports none); coverage says how many did.
    const sum = (k: "promptTokens" | "completionTokens") => (out.turns.some((t) => t[k] !== null) ? out.turns.reduce((a, t) => a + (t[k] ?? 0), 0) : null);
    const turnsWithUsage = out.turns.filter((t) => t.promptTokens !== null && t.completionTokens !== null).length;
    // Estimates for the turns without provider usage, kept apart from the provider counts above.
    const estimatedTokens = sumEstimates(out.turns.map((t) => t.estimatedTokens));
    const slowTurns = slowTurnsOf(out.turns);
    const costs = out.turns.map((t) => costOf(t.executedModel, t.promptTokens, t.completionTokens, pricing));
    const cost = costs.every((c) => c !== null) ? costs.reduce((a, c) => a + c!, 0) : null;
    const reasoning = out.turns.some((t) => typeof t.reasoningTokens === "number") ? out.turns.reduce((a, t) => a + (t.reasoningTokens ?? 0), 0) : null;
    const modelPerTurn = out.turns.map((t) => t.executedModel);
    let switches = 0;
    for (let i = 1; i < modelPerTurn.length; i++) if (modelPerTurn[i] && modelPerTurn[i - 1] && modelPerTurn[i] !== modelPerTurn[i - 1]) switches++;
    const shared = {
      ...common,
      modelPerTurn,
      decisionIds: out.turns.map((t) => t.decisionId).filter((x): x is string => !!x),
      requestIds: out.turns.map((t) => t.requestId).filter((x): x is string => !!x),
      turns: out.turns.length,
      toolCalls: out.toolCallCount,
      retries: out.turns.reduce((a, t) => a + t.retries, 0),
      infraRetries: out.turns.reduce((a, t) => a + (t.infraRetries ?? 0), 0),
      ttftMs: out.turns[0]?.ttftMs ?? null,
      latencyMs: out.turns.reduce((a, t) => a + t.latencyMs, 0),
      inputTokens: sum("promptTokens"),
      outputTokens: sum("completionTokens"),
      reasoningTokens: reasoning,
      tokenCoverage: { turnsWithUsage, turns: out.turns.length },
      ...(estimatedTokens ? { estimatedTokens } : {}),
      ...(slowTurns.length ? { slowTurns } : {}),
      maxTurnLatencyMs: out.turns.length ? Math.round(Math.max(...out.turns.map((t) => t.latencyMs))) : null,
      costUsd: cost,
      costKnown: cost !== null,
      finishReason: out.turns.at(-1)?.finishReason ?? null,
      ...(V2
        ? {
            wallMs: out.wallMs ?? null,
            toolMs: out.turns.reduce((a, t) => a + (t.toolMs ?? 0), 0),
            modelSwitches: switches,
            sessionActions: out.turns.map((t) => t.sessionAction ?? null),
            lengthTruncations: out.lengthTruncations ?? 0,
            onTruncation,
            toolset,
            endedBy: out.endedBy,
          }
        : {}),
    };
    // Snapshot the agent's workspace BEFORE evaluation, which copies pristine and hidden tests over it.
    let diff: SessionArtifact["workspace"];
    try {
      diff = workspaceDiff(join(task.dir, "workspace"), ws.dir);
    } catch (err) {
      diff = { error: (err as Error).message };
    }
    let evaluation: SessionArtifact["evaluation"] = null;
    // v3 two-phase tasks: per-phase turns, models, time and status (issue #13).
    let evalForPhases: Pick<EvalResult, "parts"> | null = null;
    const done = (rec: RunRecord) => {
      const ph = phaseOutcomes(task, out.turns, evalForPhases);
      return { rec: ph ? { ...rec, phases: ph.phases, phaseSwitch: ph.phaseSwitch } : rec, artifact: artifact(out.transcript, diff, evaluation) };
    };
    if (out.endedBy === "error") {
      return done({
        ...shared,
        status: "error",
        ...(V2 ? { failureKind: "error_infra" as const } : {}),
        detail: `turn ${out.turns.length}: ${out.error!.code}: ${out.error!.message}`,
        errorCode: out.error!.code,
        httpStatus: out.error!.httpStatus,
      });
    }
    let ev;
    try {
      ev = await evaluateAgentWorkspace(task, ws.dir);
    } catch (err) {
      if (!V2) throw err;
      return done({ ...shared, status: "error", failureKind: "eval_error", detail: `evaluator error: ${(err as Error).message}` });
    }
    evaluation = { status: ev.status, detail: ev.detail, ...(ev.testOutput ? { testOutput: ev.testOutput } : {}) };
    evalForPhases = ev;
    if (ev.status === "passed") return done({ ...shared, status: "passed", detail: `${ev.detail}; ended by ${out.endedBy} after ${out.turns.length} turns` });
    const status = out.endedBy === "final_answer" ? (ev.status === "invalid" ? "invalid" : "failed") : "incomplete";
    const failureKind = !V2
      ? undefined
      : out.endedBy === "final_answer"
        ? undefined
        : out.endedBy === "truncated"
          ? ("incomplete_length" as const)
          : out.endedBy === "timeout"
            ? ("incomplete_timeout" as const)
            : ("incomplete_turns" as const);
    return done({
      ...shared,
      status: V2 ? status : out.endedBy === "final_answer" ? "failed" : "incomplete",
      ...(failureKind ? { failureKind } : {}),
      detail: `${ev.detail}; ended by ${out.endedBy} after ${out.turns.length} turns${out.lengthTruncations ? ` (${out.lengthTruncations} turn(s) hit max_tokens)` : ""}`,
      ...(ev.testOutput ? { testOutputTail: ev.testOutput.slice(-1500) } : {}),
    });
  } finally {
    ws.dispose();
  }
}

let modelsJson: { models?: { id: string; providerModelId?: string }[] } | null = null;
function providerModelId(id: string): string | null {
  if (!modelsJson) {
    try {
      modelsJson = JSON.parse(readFileSync(resolve(REPO, process.env["MODELS_CONFIG_PATH"] ?? "config/models.json"), "utf8"));
    } catch {
      modelsJson = {};
    }
  }
  return modelsJson?.models?.find((m) => m.id === id)?.providerModelId ?? null;
}

/** Add gateway-side routing facts (selected model, fallbacks, quality source) from routing_decisions. */
async function enrichFromDatabase(records: RunRecord[]) {
  const url = process.env["DATABASE_URL"];
  const ids = records.flatMap((r) => r.decisionIds);
  if (!url || !ids.length) return;
  try {
    const { default: postgres } = await import("postgres");
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const rows = await sql<
        { decision_id: string; selected_model: string | null; fallback_occurred: boolean; quality_source: string | null; session_action: string | null; session_reason: string | null; task_phase: string | null }[]
      >`
        select decision_id, selected_model, fallback_occurred, quality_source, session_action, session_reason, task_phase
        from routing_decisions where decision_id in ${sql(ids)}`;
      const byId = new Map(rows.map((r) => [r.decision_id, r]));
      for (const r of records) {
        if (!r.decisionIds.length) continue;
        const rs = r.decisionIds.map((d) => byId.get(d)).filter((x) => !!x);
        r.routing = {
          selectedModels: rs.map((x) => x!.selected_model ?? "none"),
          fallbacks: rs.filter((x) => x!.fallback_occurred).length,
          qualitySources: [...new Set(rs.map((x) => x!.quality_source ?? "none"))],
          sessionActions: rs.map((x) => x!.session_action ?? "none"),
          sessionReasons: rs.map((x) => x!.session_reason ?? "none"),
          phases: rs.map((x) => x!.task_phase ?? "none"),
        };
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  } catch (err) {
    console.warn(`routing telemetry enrichment skipped: ${(err as Error).message}`);
  }
}

function buildNotes(
  tasks: BenchTask[],
  cls: Map<string, { category: string; complexity: string }>,
  summaries: ReturnType<typeof summarize>[],
  servableCount: number,
  pricing: Map<string, unknown>,
  skipped: { strategy: string; reason: string }[],
  runs: number,
  split: string,
  loadedDataset: string | null,
): string[] {
  const n = tasks.length;
  const notes = [
    `Small sample: ${n} tasks × ${runs} run(s) per strategy. One task is ${(100 / n).toFixed(1)} percentage points; differences of one or two tasks are not evidence of improvement.`,
    split === "dev"
      ? "This is the DEVELOPMENT split. Quality scores are derived from it, so routed strategies evaluated here are not an unbiased test."
      : "This is the HOLDOUT split. Routing weights, tiers and quality scores were committed before this run (see git sha); nothing was tuned on these tasks.",
  ];
  const unpriced = [...pricing.entries()].filter(([, p]) => !p).map(([m]) => m);
  if (unpriced.length) notes.push(`${unpriced.length}/${servableCount} servable models have no pricing (NVIDIA NIM free tier: \`pricing: null\`). Monetary cost and cost per successful task are therefore UNKNOWN, not zero; a token-count proxy is shown instead. The \`cheapest\` strategy ranks by verified prices, else by operator-declared \`relativeCost\` values (a proxy, not money), and is refused (400 strategy_unavailable) when the eligible models have neither.`);
  if (skipped.some((s) => s.strategy === "auto:research")) notes.push("Research-model routing was not run: no predictor is deployed (docs/RESEARCH_MODEL_INTEGRATION.md). No numbers are reported for it.");
  if (!loadedDataset) notes.push("The gateway had no benchmark quality scores loaded: routed strategies used provisional tier heuristics.");
  const mismatched = tasks.filter((t) => cls.get(t.id) && t.category !== cls.get(t.id)!.category);
  if (mismatched.length) notes.push(`Routy's classifier disagreed with the author's label on ${mismatched.length}/${n} tasks (${mismatched.map((t) => `${t.id}: ${cls.get(t.id)!.category}`).join(", ")}).`);
  const errs = summaries.reduce((a, s) => a + s.error, 0);
  if (errs) notes.push(`${errs} run(s) ended in infrastructure errors (rate limits, timeouts, upstream failures). They are counted as non-passing in every rate.`);
  notes.push("Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.");
  return notes;
}

type QualityModels = Record<string, { overall: { passed: number; total: number }; categories: Record<string, { passed: number; total: number }> }>;

function writeQualityScores(records: RunRecord[], datasetVersion: string, gitSha: string, path: string, merge: boolean, toolset: Toolset | null) {
  // Dev split, fixed strategies, FIRST run only (repeats are not independent samples),
  // infrastructure and evaluator errors excluded (they say nothing about model quality).
  const models: QualityModels = {};
  for (const r of records) {
    if (!r.strategy.startsWith("fixed:") || r.split !== "dev" || r.run !== 1 || r.status === "error") continue;
    const m = r.strategy.slice(6);
    const e = (models[m] ??= { overall: { passed: 0, total: 0 }, categories: {} });
    const ok = r.status === "passed" ? 1 : 0;
    e.overall.passed += ok;
    e.overall.total += 1;
    const cat = r.routedCategory;
    if (cat) {
      const c = (e.categories[cat] ??= { passed: 0, total: 0 });
      c.passed += ok;
      c.total += 1;
    }
  }
  // --merge: per-dataset counts are kept separately, so re-running one dataset replaces (never double counts) it.
  let datasets: Record<string, { gitSha: string; models: QualityModels }> = { [datasetVersion]: { gitSha, models } };
  // The agent tool set behind each v2 dataset's counts (v1 has one fixed tool set and is not listed).
  let toolsets: Record<string, string> = {};
  if (merge && existsSync(path)) {
    const prev = JSON.parse(readFileSync(path, "utf8")) as { datasetVersion: string; gitSha?: string; models: QualityModels; datasets?: typeof datasets; toolsets?: Record<string, string> };
    const prevSets = prev.datasets ?? { [prev.datasetVersion]: { gitSha: prev.gitSha ?? "", models: prev.models } };
    datasets = { ...prevSets, [datasetVersion]: { gitSha, models } };
    toolsets = { ...(prev.toolsets ?? {}) };
    delete toolsets[datasetVersion];
  }
  if (toolset) toolsets[datasetVersion] = toolset;
  const versions = Object.keys(datasets).sort();
  const total: QualityModels = {};
  for (const v of versions)
    for (const [m, e] of Object.entries(datasets[v]!.models)) {
      const t = (total[m] ??= { overall: { passed: 0, total: 0 }, categories: {} });
      t.overall.passed += e.overall.passed;
      t.overall.total += e.overall.total;
      for (const [c, pc] of Object.entries(e.categories)) {
        const tc = (t.categories[c] ??= { passed: 0, total: 0 });
        tc.passed += pc.passed;
        tc.total += pc.total;
      }
    }
  const file = {
    version: "1",
    generatedAt: new Date().toISOString(),
    source: "benchmark_dev",
    datasetVersion: versions.join("+"),
    split: "dev",
    gitSha,
    note: "Pass counts from the DEV split only (fixed-model runs, first run, infrastructure/evaluator errors excluded), summed over the datasets listed in `datasets`. Categories are Routy's classifier output for each task. Regenerate with `pnpm bench --split dev --strategies fixed --write-quality-scores [--dataset v2 --merge]`.",
    models: total,
    ...(versions.length > 1 || merge ? { datasets } : {}),
    ...(Object.keys(toolsets).length ? { toolsets } : {}),
  };
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
  console.log(`Wrote quality scores (${file.datasetVersion}) for ${Object.keys(total).length} models to ${path} (restart Routy to load them).`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
