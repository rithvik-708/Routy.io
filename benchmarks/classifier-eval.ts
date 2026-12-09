/**
 * Offline classifier evaluation: runs Routy's feature extraction, task classifier and
 * complexity estimator on the exact first request the benchmark sends for each task,
 * and compares the result with the task author's labels. No gateway, no network.
 *
 *   pnpm bench:classifier                    dev split of v1 and v2 (the default)
 *   pnpm bench:classifier --split holdout    EVALUATION ONLY: never tune on these results
 *   pnpm bench:classifier --json             machine-readable output
 *
 * Author complexity exists only for v2 tasks (simple / moderate / complex). It is compared
 * with Routy's levels as simple ~ low, moderate ~ medium, complex ~ high or very_high.
 */
import { parseArgs } from "node:util";
import { classifyTask } from "../src/core/routing/classification/task-classifier.js";
import { estimateComplexity } from "../src/core/routing/complexity/complexity-estimator.js";
import { extractFeatures } from "../src/core/routing/features/feature-extractor.js";
import { loadRoutingConfigFile } from "../src/core/routing/routing.config.js";
import type { ComplexityLevel, RoutingRequest } from "../src/core/routing/routing.types.js";
import type { ChatMessage, ToolDefinition } from "../src/core/inference/inference.types.js";
import { AGENT_SYSTEM_PROMPT, AGENT_TOOLS, DEFAULT_TOOLSET, v2Toolset } from "./lib/agent.js";
import { benchArgv } from "./lib/cli-args.js";
import { loadRegistry } from "./lib/holdouts.js";
import { loadTasks, type BenchTask } from "./lib/tasks.js";

const { values: args } = parseArgs({
  args: benchArgv(),
  options: {
    split: { type: "string", default: "dev" },
    datasets: { type: "string", default: "v1,v2" },
    config: { type: "string", default: "config/routing.json" },
    json: { type: "boolean", default: false },
  },
  strict: true,
  allowPositionals: false,
});

const AUTHOR_LEVEL: Record<string, ComplexityLevel[]> = {
  simple: ["low"],
  moderate: ["medium"],
  complex: ["high", "very_high"],
};

export interface ClassifierEvalRow {
  dataset: string;
  id: string;
  split: string;
  authorCategory: string;
  routyCategory: string;
  categoryMatch: boolean;
  authorComplexity: string | null;
  routyComplexity: ComplexityLevel;
  complexityScore: number;
  complexityMatch: boolean | null;
  signals: string[];
}

/** The first request the benchmark sends for a task (same as benchmarks/run.ts firstMessages + tools). */
export function firstRequest(t: BenchTask, dataset: string): RoutingRequest {
  const v2 = dataset !== "v1"; // v2 and later share the agent tools and prompts
  // Same tools and prompt as a default benchmark run (v2: the default tool set).
  const system = t.kind === "agent" ? (t.system ?? (v2 ? v2Toolset(DEFAULT_TOOLSET).system : AGENT_SYSTEM_PROMPT)) : t.system;
  const messages: ChatMessage[] = [...(system ? [{ role: "system" as const, content: system }] : []), { role: "user", content: t.renderedPrompt }];
  const tools = t.kind === "agent" ? ((v2 ? v2Toolset(DEFAULT_TOOLSET).tools : AGENT_TOOLS) as unknown as ToolDefinition[]) : undefined;
  return { requestId: `eval_${t.id}`, messages, stream: false, constraints: {}, ...(tools ? { tools } : {}) };
}

export function evaluateClassifier(datasets: string[], split: string, configPath: string): ClassifierEvalRow[] {
  if (split !== "dev") {
    // Issue #14: a sealed holdout's labels must not be seen before its one run.
    const reg = loadRegistry();
    for (const d of datasets) {
      const sealed = reg.datasets[d]?.status === "sealed" && loadTasks(d).some((t) => t.split === "holdout");
      if (sealed) throw new Error(`the ${d} holdout is sealed (never run): evaluating the classifier on it would expose its labels. Use the dev split.`);
    }
  }
  const cfg = loadRoutingConfigFile(configPath);
  const rows: ClassifierEvalRow[] = [];
  for (const dataset of datasets) {
    for (const t of loadTasks(dataset)) {
      if (split !== "all" && t.split !== split) continue;
      const f = extractFeatures(firstRequest(t, dataset), cfg.features);
      const cls = classifyTask(f);
      const cx = estimateComplexity(f, cfg.complexity);
      const authorComplexity = (t as { complexity?: string }).complexity ?? null;
      rows.push({
        dataset,
        id: t.id,
        split: t.split,
        authorCategory: t.category,
        routyCategory: cls.primaryCategory,
        categoryMatch: cls.primaryCategory === t.category,
        authorComplexity,
        routyComplexity: cx.level,
        complexityScore: cx.score,
        complexityMatch: authorComplexity ? (AUTHOR_LEVEL[authorComplexity] ?? []).includes(cx.level) : null,
        signals: cls.signals,
      });
    }
  }
  return rows;
}

function main() {
  const datasets = args.datasets!.split(",").map((s) => s.trim()).filter(Boolean);
  const split = args.split!;
  if (!["dev", "holdout", "all"].includes(split)) throw new Error(`--split must be dev, holdout or all (got ${split})`);
  const rows = evaluateClassifier(datasets, split, args.config!);
  if (args.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (split !== "dev") {
    console.log("NOTE: holdout tasks are for evaluation only. Do not tune the classifier on these results.");
    const reg = loadRegistry();
    for (const d of datasets) console.log(`  ${d} holdout: ${reg.datasets[d]?.status ?? "not registered"}`);
    console.log("");
  }
  console.log("| Task | Author category | Routy category | Author complexity | Routy complexity (score) |");
  console.log("|---|---|---|---|---|");
  for (const r of rows) {
    const cat = r.categoryMatch ? r.routyCategory : `**${r.routyCategory}**`;
    const cx = r.complexityMatch === false ? `**${r.routyComplexity}** (${r.complexityScore})` : `${r.routyComplexity} (${r.complexityScore})`;
    console.log(`| ${r.dataset}/${r.id} | ${r.authorCategory} | ${cat} | ${r.authorComplexity ?? "–"} | ${cx} |`);
  }
  const cat = rows.filter((r) => r.categoryMatch).length;
  const withCx = rows.filter((r) => r.complexityMatch !== null);
  const cx = withCx.filter((r) => r.complexityMatch).length;
  const dist = Object.entries(rows.reduce<Record<string, number>>((m, r) => ((m[r.routyComplexity] = (m[r.routyComplexity] ?? 0) + 1), m), {}));
  console.log(`\nCategory agreement (exact): ${cat}/${rows.length}`);
  console.log(`Complexity agreement (v2 author levels): ${cx}/${withCx.length}`);
  console.log(`Routy complexity distribution: ${dist.map(([k, v]) => `${k}=${v}`).join(", ")}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
