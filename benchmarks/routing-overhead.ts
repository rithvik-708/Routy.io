/**
 * Measures the routing decision overhead (engine.decide) in-process, with the
 * shipped config/models.json, config/routing.json and quality scores. No network,
 * no providers: this isolates the pre-inference work the gateway adds.
 *
 *   pnpm bench:routing-overhead [--iterations 1000] [--strategy balanced]
 *
 * Inputs: every benchmark task's first request, plus synthetic agent-sized
 * requests (long histories, large tool outputs, 30 tool schemas, ~120K chars),
 * because short prompts alone would flatter the p95.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadModelsFile } from "../src/config/models.js";
import type { ChatMessage, ToolDefinition } from "../src/core/inference/inference.types.js";
import { ModelRegistry } from "../src/core/models/model-registry.js";
import { ProviderHealthTracker } from "../src/core/providers/health-tracker.js";
import { DisabledResearchPredictor } from "../src/core/routing/prediction/research-model.adapter.js";
import { loadQualityScoresFile, QualityStore } from "../src/core/routing/quality/quality-store.js";
import { loadRoutingConfigFile } from "../src/core/routing/routing.config.js";
import { RoutingEngine } from "../src/core/routing/routing.engine.js";
import type { RoutingRequest } from "../src/core/routing/routing.types.js";
import { InMemoryRoutingStats } from "../src/core/routing/stats/routing-stats.js";
import { AGENT_SYSTEM_PROMPT, AGENT_TOOLS } from "./lib/agent.js";
import { percentile } from "./lib/report.js";
import { BENCH_ROOT, loadTasks } from "./lib/tasks.js";

const { values: args } = parseArgs({
  options: { iterations: { type: "string", default: "1000" }, strategy: { type: "string", default: "balanced" } },
  allowPositionals: true,
});
const iterations = Math.max(10, Number(args.iterations));
const REPO = resolve(BENCH_ROOT, "..");

const models = new ModelRegistry(loadModelsFile(join(REPO, "config/models.json")), (p) => p === "nvidia-nim");
const cfg = loadRoutingConfigFile(join(REPO, "config/routing.json"));
const quality = loadQualityScoresFile(join(REPO, "config/quality-scores.json"));
const stats = new InMemoryRoutingStats(cfg.stats.inMemoryWindowSize, cfg.stats.windowHours, { recentWindowHours: cfg.stats.recentWindowHours, minRebuildMs: cfg.stats.inMemoryRebuildMs });
/** One finished request, as the gateway feeds stats after every request (TELEMETRY_SINK=log). */
let observed = 0;
const observeOne = () => {
  const m = models.listAll()[observed % models.listAll().length]!;
  const latencyMs = 2_000 + ((observed * 37) % 8_000);
  observed++;
  stats.observe({ modelId: m.id, success: true, providerFailure: false, latencyMs, ttftMs: Math.round(latencyMs * 0.15), generationMs: Math.round(latencyMs * 0.85), outputTokens: 300, category: "code_generation", timestamp: Date.now() });
};
// Realistic history so the latency/output-length estimators take their historical paths.
// Synthetic latencies scale with each model's configured fallback latency (bigger models are slower).
for (const m of models.listAll()) {
  const base = cfg.models[m.id]?.fallbackLatencyMs ?? cfg.defaultFallbackLatencyMs;
  for (let i = 0; i < 50; i++) {
    const latencyMs = Math.round(base * (0.5 + (i % 10) / 10));
    const ttftMs = Math.round(latencyMs * 0.15);
    stats.observe({ modelId: m.id, success: i % 17 !== 0, providerFailure: i % 17 === 0, latencyMs, ttftMs, generationMs: latencyMs - ttftMs, outputTokens: 100 + ((i * 53) % 1200), category: "code_generation", timestamp: Date.now() });
  }
}
const engine = new RoutingEngine({
  config: cfg,
  models,
  providerHealth: new ProviderHealthTracker(),
  modelHealth: new ProviderHealthTracker(),
  stats,
  quality: new QualityStore(quality, cfg.quality, cfg.models),
  predictor: new DisabledResearchPredictor(),
  isProviderAvailable: (p) => p === "nvidia-nim",
});

const toolDefs = (n: number): ToolDefinition[] =>
  Array.from({ length: n }, (_, i) => ({
    type: "function",
    function: {
      name: `tool_${i}`,
      description: `Tool number ${i}: performs an operation on the repository and returns structured output. `.repeat(3),
      parameters: { type: "object", properties: { path: { type: "string" }, query: { type: "string" }, limit: { type: "integer" }, options: { type: "object", properties: { recursive: { type: "boolean" } } } }, required: ["path"] },
    },
  }));

const code = "export function handler(req, res) {\n  const items = req.body.items.map((x) => ({ ...x, total: x.qty * x.price }));\n  if (!items.length) throw new Error('empty');\n  return res.json({ items });\n}\n";
function agentHistory(turns: number, toolOutputChars: number): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: "system", content: AGENT_SYSTEM_PROMPT + "\n" + "Project conventions: use ES modules, write tests with node:test. ".repeat(40) }];
  msgs.push({ role: "user", content: "The checkout service fails with TypeError: cannot read properties of undefined (reading 'map') in src/handler.js when the cart is empty. Debug it, fix the bug, add a regression test and make sure the whole suite passes." });
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: "assistant", content: null, toolCalls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `src/file${i}.js` }) } }] });
    msgs.push({ role: "tool", toolCallId: `c${i}`, content: ("```js\n" + code + "```\n").repeat(Math.ceil(toolOutputChars / (code.length + 10))).slice(0, toolOutputChars) });
  }
  return msgs;
}

const inputs: { name: string; request: RoutingRequest }[] = [];
for (const t of loadTasks("v1")) {
  const messages: ChatMessage[] = t.kind === "agent" ? [{ role: "system", content: AGENT_SYSTEM_PROMPT }, { role: "user", content: t.renderedPrompt }] : [{ role: "user", content: t.renderedPrompt }];
  inputs.push({ name: `task:${t.id}`, request: { requestId: "req_overhead", messages, stream: true, constraints: {}, ...(t.kind === "agent" ? { tools: AGENT_TOOLS as unknown as ToolDefinition[] } : {}) } });
}
inputs.push({ name: "synthetic:agent-10-turns-2k-tools-30", request: { requestId: "req_overhead", messages: agentHistory(10, 2_000), stream: true, constraints: {}, tools: toolDefs(30) } });
inputs.push({ name: "synthetic:agent-40-turns-3k-tools-30 (~120K chars)", request: { requestId: "req_overhead", messages: agentHistory(40, 3_000), stream: true, constraints: {}, tools: toolDefs(30) } });
inputs.push({ name: "synthetic:single-message-200K-chars", request: { requestId: "req_overhead", messages: [{ role: "user", content: ("Summarise the incident log below.\n" + "2026-03-14T10:22:31Z level=ERROR service=billing msg=timeout\n".repeat(3500)).slice(0, 200_000) }], stream: false, constraints: {} } });

const charsOf = (r: RoutingRequest) => JSON.stringify(r.messages).length + JSON.stringify(r.tools ?? []).length;

async function main() {
  // Warm-up (JIT).
  for (let i = 0; i < 50; i++) for (const inp of inputs) await engine.decide(inp.request, { mode: "intelligent", strategy: args.strategy, decisionId: "rd_warm" });

  const all: number[] = [];
  const perInput: { name: string; chars: number; p50: number; p95: number; max: number; selected: string }[] = [];
  const perInputIters = Math.max(10, Math.ceil(iterations / inputs.length));
  for (const inp of inputs) {
    const xs: number[] = [];
    let selected = "";
    for (let i = 0; i < perInputIters; i++) {
      // Interleave observations, as live traffic does: a decision may have to rebuild the
      // in-memory snapshot (rate-limited by stats.inMemoryRebuildMs), and that cost is measured.
      observeOne();
      const t0 = performance.now();
      const d = await engine.decide(inp.request, { mode: "intelligent", strategy: args.strategy, decisionId: "rd_bench" });
      xs.push(performance.now() - t0);
      selected = d.selectedModel;
    }
    all.push(...xs);
    perInput.push({ name: inp.name, chars: charsOf(inp.request), p50: percentile(xs, 0.5)!, p95: percentile(xs, 0.95)!, max: Math.max(...xs), selected });
  }
  const synthetic = perInput.filter((p) => p.name.startsWith("synthetic:"));
  const summary = {
    strategy: args.strategy,
    decisions: all.length,
    p50Ms: percentile(all, 0.5),
    p95Ms: percentile(all, 0.95),
    p99Ms: percentile(all, 0.99),
    maxMs: Math.max(...all),
    targetP95Ms: 50,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    qualityScoresLoaded: quality !== null,
    generatedAt: new Date().toISOString(),
  };
  const fmt = (x: number | null) => (x === null ? "–" : x.toFixed(3));
  const md = [
    `# Routing decision overhead (${args.strategy})`,
    "",
    `In-process \`RoutingEngine.decide()\`, ${summary.decisions} decisions over ${inputs.length} inputs, ${summary.platform}, Node ${summary.node}. No network or provider calls are included.`,
    "",
    `**Overall: p50 ${fmt(summary.p50Ms)} ms, p95 ${fmt(summary.p95Ms)} ms, p99 ${fmt(summary.p99Ms)} ms, max ${fmt(summary.maxMs)} ms** (target: p95 < 50 ms, measured, not guaranteed).`,
    "",
    `Synthetic agent-sized inputs only: p95 ${fmt(percentile(synthetic.map((s) => s.p95), 1))} ms (worst input).`,
    "",
    "| Input | Chars | p50 ms | p95 ms | max ms | Selected |",
    "|---|---|---|---|---|---|",
    ...perInput.map((p) => `| ${p.name} | ${p.chars} | ${fmt(p.p50)} | ${fmt(p.p95)} | ${fmt(p.max)} | ${p.selected} |`),
    "",
  ].join("\n");
  const outDir = join(BENCH_ROOT, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-overhead`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "overhead.json"), JSON.stringify({ summary, perInput }, null, 2));
  writeFileSync(join(outDir, "report.md"), md);
  console.log(md);
  console.log(`Wrote ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
