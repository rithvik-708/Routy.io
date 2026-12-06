/**
 * Routy routing benchmark runner. Talks to a RUNNING gateway with real provider
 * credentials (live, rate-limited API calls). Never part of `pnpm test`.
 *
 *   pnpm bench --split dev --strategies fixed --write-quality-scores
 *   pnpm bench --split holdout --strategies auto:balanced,auto:cheapest,auto:research,fixed --runs 2
 *
 * Options:
 *   --split dev|holdout|all        which tasks (default dev)
 *   --strategies a,b,...           fixed | fixed:<model> | auto:<strategy>   (default fixed,auto:cheapest,auto:balanced,auto:research)
 *   --tasks id,id                  subset of task ids (debugging only; reported)
 *   --runs N                       repetitions per (strategy, task) (default 1)
 *   --pause-ms N                   pause between strategy blocks (default 30000: model health cooldown)
 *   --timeout-ms N                 per-request client timeout (default 300000)
 *   --write-quality-scores         dev split only: write config/quality-scores.json from fixed runs
 *   --resume <dir>                 continue a previous run directory (completed non-error runs are kept)
 *   --allow-dirty                  allow a holdout run with uncommitted config/source changes
 *   --allow-tier-quality           allow holdout auto runs without benchmark quality scores loaded
 *
 * Env (read from .env via --env-file): ROUTY_API_KEY (required), ROUTY_ADMIN_API_KEY,
 * ROUTY_BASE_URL (default http://127.0.0.1:$PORT), DATABASE_URL (optional enrichment).
 * Keys are never printed or written to results.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AGENT_SYSTEM_PROMPT, AGENT_TOOLS, runAgent } from "./lib/agent.js";
import { RoutyClient } from "./lib/client.js";
import { evaluateAgentWorkspace, evaluateChat } from "./lib/evaluate.js";
import { oracleRecords, renderReport, summarize, type ReportMeta, type RunRecord } from "./lib/report.js";
import { createWorkspace } from "./lib/sandbox.js";
import { BENCH_ROOT, loadManifest, loadTasks, type BenchTask } from "./lib/tasks.js";

const REPO = resolve(BENCH_ROOT, "..");
const TEMPERATURE = 0;

const { values: args } = parseArgs({
  options: {
    split: { type: "string", default: "dev" },
    strategies: { type: "string", default: "fixed,auto:cheapest,auto:balanced,auto:research" },
    tasks: { type: "string" },
    runs: { type: "string", default: "1" },
    "pause-ms": { type: "string", default: "30000" },
    "timeout-ms": { type: "string", default: "300000" },
    "write-quality-scores": { type: "boolean", default: false },
    resume: { type: "string" },
    "allow-dirty": { type: "boolean", default: false },
    "allow-tier-quality": { type: "boolean", default: false },
    dataset: { type: "string", default: "v1" },
  },
  allowPositionals: true,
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
const split = args.split as "dev" | "holdout" | "all";
if (!["dev", "holdout", "all"].includes(split)) throw new Error("--split must be dev, holdout or all");
if (args["write-quality-scores"] && split !== "dev") throw new Error("--write-quality-scores only works on the dev split (never tune on holdout)");

const client = new RoutyClient({ baseUrl, apiKey, timeoutMs: Number(args["timeout-ms"]), maxRetries: 4 });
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
  data: { id: string; servable: boolean; quality: { overall: { source: string } | null; benchmark_dataset: string | null } }[];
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
  // Holdout: run routed strategies BEFORE fixed ones so fixed-model traffic (429s, stats) cannot steer them.
  if (split !== "dev") strategies.sort((a, b) => Number(a.startsWith("fixed:")) - Number(b.startsWith("fixed:")));

  // Holdout discipline.
  const dirty = git("status", "--porcelain", "--", "config", "src", "benchmarks/tasks", "benchmarks/lib") !== "";
  if (split !== "dev" && dirty && !args["allow-dirty"]) throw new Error("holdout runs require committed config/source (commit first, or --allow-dirty and it will be reported)");
  const qualityPath = resolve(REPO, process.env["QUALITY_SCORES_PATH"] ?? "config/quality-scores.json");
  const qualityFile = existsSync(qualityPath) ? (JSON.parse(readFileSync(qualityPath, "utf8")) as { datasetVersion?: string; gitSha?: string }) : null;
  const loadedDataset = routingModels.data.find((m) => m.quality.benchmark_dataset)?.quality.benchmark_dataset ?? null;
  if (split !== "dev" && strategies.some((s) => s.startsWith("auto:")) && loadedDataset !== manifest.version && !args["allow-tier-quality"]) {
    throw new Error(`the gateway has not loaded benchmark quality scores for ${manifest.version} (restart Routy after --write-quality-scores, or pass --allow-tier-quality)`);
  }

  // Output directory (resume or new).
  const outDir = args.resume ? resolve(args.resume) : join(BENCH_ROOT, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-${split}`);
  mkdirSync(outDir, { recursive: true });
  const jsonl = join(outDir, "runs.jsonl");
  const previous: RunRecord[] = existsSync(jsonl)
    ? readFileSync(jsonl, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as RunRecord)
    : [];
  const done = new Map(previous.filter((r) => r.status !== "error").map((r) => [`${r.strategy}|${r.taskId}|${r.run}`, r]));

  // Routy's own classification of each task (dry run, no inference).
  const classification = new Map<string, { category: string; complexity: string }>();
  for (const t of tasks) {
    const res = await client
      .postJson<{ decision?: { taskCategory: string; complexity: string } }>("/v1/routing/explain", { model: "auto", messages: firstMessages(t), ...(t.kind === "agent" ? { tools: AGENT_TOOLS } : {}) }, adminKey)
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

  const startedAt = new Date().toISOString();
  const records: RunRecord[] = [];
  for (const [bi, strategy] of strategies.entries()) {
    if (bi > 0 && pauseMs > 0) await sleep(pauseMs);
    for (let run = 1; run <= runs; run++) {
      for (const task of tasks) {
        const key = `${strategy}|${task.id}|${run}`;
        const prior = done.get(key);
        if (prior) {
          records.push(prior);
          continue;
        }
        const rec = await runOne(strategy, task, run, classification.get(task.id), pricing);
        records.push(rec);
        appendFileSync(jsonl, JSON.stringify(rec) + "\n");
        const models = [...new Set(rec.modelPerTurn.filter(Boolean))].join("→") || "–";
        console.log(`[${strategy}] ${task.id} run ${run}: ${rec.status} (${models}, ${(rec.latencyMs / 1000).toFixed(1)} s${rec.retries ? `, ${rec.retries} retries` : ""}) ${rec.status === "passed" ? "" : rec.detail.slice(0, 100)}`);
      }
    }
  }

  await enrichFromDatabase(records);

  const agentIds = new Set(tasks.filter((t) => t.kind === "agent").map((t) => t.id));
  const summaries = strategies.map((s) => summarize(s, records.filter((r) => r.strategy === s), agentIds));
  const fixedCount = strategies.filter((s) => s.startsWith("fixed:")).length;
  const oracle = fixedCount > 1 ? summarize("oracle", oracleRecords(records), agentIds) : null;

  const qualitySources: Record<string, string | null> = {};
  for (const m of routingModels.data) if (m.servable) qualitySources[m.id] = m.quality.overall?.source ?? null;
  const gitSha = git("rev-parse", "HEAD");
  const notes = buildNotes(tasks, classification, summaries, servable.length, pricing, skipped, runs, split, loadedDataset);
  const meta: ReportMeta = {
    datasetVersion: manifest.version,
    split: args.tasks ? `${split} (subset: ${tasks.map((t) => t.id).join(", ")})` : split,
    runs,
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
  };
  writeFileSync(join(outDir, "results.json"), JSON.stringify({ meta, summaries, oracle, records }, null, 2));
  writeFileSync(join(outDir, "report.md"), renderReport(meta, records, summaries, oracle));
  console.log(`\nWrote ${join(outDir, "report.md")}`);
  for (const s of summaries) console.log(`  ${s.strategy.padEnd(34)} pass ${(s.passRate * 100).toFixed(1)}%  p95 ${s.latencyP95Ms ? (s.latencyP95Ms / 1000).toFixed(1) : "–"} s  errors ${s.error}`);
  if (oracle) console.log(`  ${"oracle (hindsight)".padEnd(34)} pass ${(oracle.passRate * 100).toFixed(1)}%`);

  if (args["write-quality-scores"]) writeQualityScores(records, manifest.version, gitSha, qualityPath);
}

function firstMessages(t: BenchTask) {
  return [
    ...(t.kind === "agent" ? [{ role: "system", content: t.system ?? AGENT_SYSTEM_PROMPT }] : t.system ? [{ role: "system", content: t.system }] : []),
    { role: "user", content: t.renderedPrompt },
  ];
}

function requestBase(strategy: string): Record<string, unknown> {
  if (strategy.startsWith("fixed:")) return { model: strategy.slice(6), temperature: TEMPERATURE };
  return { model: "auto", temperature: TEMPERATURE, routing: { strategy: strategy.slice(5) } };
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
): Promise<RunRecord> {
  const base = requestBase(strategy);
  const startedAt = new Date().toISOString();
  const common = { strategy, taskId: task.id, split: task.split, category: task.category, routedCategory: cls?.category ?? null, routedComplexity: cls?.complexity ?? null, run, startedAt };

  if (task.kind === "chat") {
    const r = await client.chat({ ...base, messages: firstMessages(task), max_tokens: task.maxTokens });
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
      costUsd: cost,
      costKnown: cost !== null,
      finishReason: r.finishReason,
    };
    if (!r.ok) return { ...shared, status: "error", detail: `${r.errorCode}: ${r.errorMessage ?? ""}`, errorCode: r.errorCode ?? "error", httpStatus: r.httpStatus };
    if (r.finishReason === "length") return { ...shared, status: "incomplete", detail: `truncated at max_tokens=${task.maxTokens}` };
    const ev = await evaluateChat(task, r.content);
    return { ...shared, status: ev.status, detail: ev.detail, ...(ev.testOutput && ev.status !== "passed" ? { testOutputTail: ev.testOutput.slice(-1500) } : {}) };
  }

  const ws = createWorkspace(join(task.dir, "workspace"));
  try {
    const out = await runAgent(client, task, ws.dir, base);
    const sum = (k: "promptTokens" | "completionTokens") => (out.turns.every((t) => t[k] !== null) ? out.turns.reduce((a, t) => a + t[k]!, 0) : null);
    const costs = out.turns.map((t) => costOf(t.executedModel, t.promptTokens, t.completionTokens, pricing));
    const cost = costs.every((c) => c !== null) ? costs.reduce((a, c) => a + c!, 0) : null;
    const shared = {
      ...common,
      modelPerTurn: out.turns.map((t) => t.executedModel),
      decisionIds: out.turns.map((t) => t.decisionId).filter((x): x is string => !!x),
      requestIds: out.turns.map((t) => t.requestId).filter((x): x is string => !!x),
      turns: out.turns.length,
      toolCalls: out.toolCallCount,
      retries: out.turns.reduce((a, t) => a + t.retries, 0),
      ttftMs: out.turns[0]?.ttftMs ?? null,
      latencyMs: out.turns.reduce((a, t) => a + t.latencyMs, 0),
      inputTokens: sum("promptTokens"),
      outputTokens: sum("completionTokens"),
      reasoningTokens: null,
      costUsd: cost,
      costKnown: cost !== null,
      finishReason: out.turns.at(-1)?.finishReason ?? null,
    };
    if (out.endedBy === "error") {
      return { ...shared, status: "error", detail: `turn ${out.turns.length}: ${out.error!.code}: ${out.error!.message}`, errorCode: out.error!.code, httpStatus: out.error!.httpStatus };
    }
    const ev = await evaluateAgentWorkspace(task, ws.dir);
    if (ev.status === "passed") return { ...shared, status: "passed", detail: `${ev.detail}; ended by ${out.endedBy} after ${out.turns.length} turns` };
    const status = out.endedBy === "final_answer" ? "failed" : "incomplete";
    return { ...shared, status, detail: `${ev.detail}; ended by ${out.endedBy} after ${out.turns.length} turns`, ...(ev.testOutput ? { testOutputTail: ev.testOutput.slice(-1500) } : {}) };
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
      const rows = await sql<{ decision_id: string; selected_model: string | null; fallback_occurred: boolean; quality_source: string | null }[]>`
        select decision_id, selected_model, fallback_occurred, quality_source from routing_decisions where decision_id in ${sql(ids)}`;
      const byId = new Map(rows.map((r) => [r.decision_id, r]));
      for (const r of records) {
        if (!r.decisionIds.length) continue;
        const rs = r.decisionIds.map((d) => byId.get(d)).filter((x) => !!x);
        r.routing = {
          selectedModels: rs.map((x) => x!.selected_model ?? "none"),
          fallbacks: rs.filter((x) => x!.fallback_occurred).length,
          qualitySources: [...new Set(rs.map((x) => x!.quality_source ?? "none"))],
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
  if (unpriced.length) notes.push(`${unpriced.length}/${servableCount} servable models have no pricing (NVIDIA NIM free tier: \`pricing: null\`). Monetary cost and cost per successful task are therefore UNKNOWN, not zero; a token-count proxy is shown instead. The \`cheapest\` strategy cannot rank by price: it uses its safe fallback order (safeDefaultModel first), so \`auto:cheapest\` effectively runs the safe default model.`);
  if (skipped.some((s) => s.strategy === "auto:research")) notes.push("Research-model routing was not run: no predictor is deployed (docs/RESEARCH_MODEL_INTEGRATION.md). No numbers are reported for it.");
  if (!loadedDataset) notes.push("The gateway had no benchmark quality scores loaded: routed strategies used provisional tier heuristics.");
  const mismatched = tasks.filter((t) => cls.get(t.id) && !sameFamily(t.category, cls.get(t.id)!.category));
  if (mismatched.length) notes.push(`Routy's classifier disagreed with the author's label on ${mismatched.length}/${n} tasks (${mismatched.map((t) => `${t.id}: ${cls.get(t.id)!.category}`).join(", ")}).`);
  const errs = summaries.reduce((a, s) => a + s.error, 0);
  if (errs) notes.push(`${errs} run(s) ended in infrastructure errors (rate limits, timeouts, upstream failures). They are counted as non-passing in every rate.`);
  notes.push("Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.");
  return notes;
}

function sameFamily(author: string, routed: string): boolean {
  if (author === routed) return true;
  const code = ["coding", "code_generation", "code_debugging", "code_review"];
  return code.includes(author) && code.includes(routed);
}

function writeQualityScores(records: RunRecord[], datasetVersion: string, gitSha: string, path: string) {
  // Dev split, fixed strategies, FIRST run only (repeats are not independent samples),
  // infrastructure errors excluded (they say nothing about model quality).
  const models: Record<string, { overall: { passed: number; total: number }; categories: Record<string, { passed: number; total: number }> }> = {};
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
  const file = {
    version: "1",
    generatedAt: new Date().toISOString(),
    source: "benchmark_dev",
    datasetVersion,
    split: "dev",
    gitSha,
    note: "Pass counts from the DEV split only (fixed-model runs, first run, infrastructure errors excluded). Categories are Routy's classifier output for each task. Regenerate with `pnpm bench --split dev --strategies fixed --write-quality-scores`.",
    models,
  };
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
  console.log(`Wrote quality scores for ${Object.keys(models).length} models to ${path} (restart Routy to load them).`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
