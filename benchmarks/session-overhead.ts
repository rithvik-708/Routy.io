/**
 * Measures what session-aware routing adds in-process (no network, no providers):
 *
 *   1. engine.decide() with a session context (adaptive affinity) vs without, on every
 *      v1 + v2 first request and synthetic agent histories.
 *   2. The per-request session path around decide(): begin -> withLock(context, commit)
 *      -> recordTurn -> release, cache hit, in-memory store.
 *   3. Cache-miss lookups from PostgreSQL (only when DATABASE_URL is set; rows are
 *      created with an "overhead-" prefix and deleted afterwards).
 *   4. Contention: many concurrent requests across and within sessions.
 *
 *   pnpm bench:session-overhead [--iterations 2000]
 *
 * Target (phase3.md): session overhead < 10 ms p95. Measured, not guaranteed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pino } from "pino";
import { loadModelsFile } from "../src/config/models.js";
import type { ChatMessage, ToolDefinition } from "../src/core/inference/inference.types.js";
import { ModelRegistry } from "../src/core/models/model-registry.js";
import { ProviderHealthTracker } from "../src/core/providers/health-tracker.js";
import { DisabledResearchPredictor } from "../src/core/routing/prediction/research-model.adapter.js";
import { loadQualityScoresFile, QualityStore } from "../src/core/routing/quality/quality-store.js";
import { loadRoutingConfigFile } from "../src/core/routing/routing.config.js";
import { RoutingEngine } from "../src/core/routing/routing.engine.js";
import type { RoutingRequest } from "../src/core/routing/routing.types.js";
import { buildSessionContext } from "../src/core/routing/session/session-context.js";
import { InMemoryRoutingStats } from "../src/core/routing/stats/routing-stats.js";
import { SessionManager, type SessionLease } from "../src/core/sessions/session-manager.js";
import { InMemorySessionStore, type SessionStore } from "../src/core/sessions/session-store.js";
import { AGENT_SYSTEM_PROMPT, AGENT_SYSTEM_PROMPT_V2, AGENT_TOOLS, AGENT_TOOLS_V2 } from "./lib/agent.js";
import { percentile } from "./lib/report.js";
import { BENCH_ROOT, loadTasks } from "./lib/tasks.js";

const { values: args } = parseArgs({ options: { iterations: { type: "string", default: "2000" } }, allowPositionals: true });
const iterations = Math.max(50, Number(args.iterations));
const REPO = resolve(BENCH_ROOT, "..");
const logger = pino({ level: "silent" });

const models = new ModelRegistry(loadModelsFile(join(REPO, "config/models.json")), (p) => p === "nvidia-nim");
const cfg = loadRoutingConfigFile(join(REPO, "config/routing.json"));
const quality = loadQualityScoresFile(join(REPO, "config/quality-scores.json"));
const stats = new InMemoryRoutingStats(cfg.stats.inMemoryWindowSize, cfg.stats.windowHours, { recentWindowHours: cfg.stats.recentWindowHours, minRebuildMs: cfg.stats.inMemoryRebuildMs });
for (const m of models.listAll()) {
  const base = cfg.models[m.id]?.fallbackLatencyMs ?? cfg.defaultFallbackLatencyMs;
  for (let i = 0; i < 50; i++) {
    const latencyMs = Math.round(base * (0.5 + (i % 10) / 10));
    stats.observe({ modelId: m.id, success: i % 17 !== 0, providerFailure: i % 17 === 0, latencyMs, ttftMs: Math.round(latencyMs * 0.15), generationMs: Math.round(latencyMs * 0.85), outputTokens: 100 + ((i * 53) % 1200), category: "code_generation", timestamp: Date.now() });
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

const code = "export function handler(req, res) {\n  const items = req.body.items.map((x) => ({ ...x, total: x.qty * x.price }));\n  return res.json({ items });\n}\n";
function agentHistory(turns: number, toolOutputChars: number): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: "system", content: AGENT_SYSTEM_PROMPT_V2 }, { role: "user", content: "Fix the failing checkout test in src/cart.mjs and make the suite pass." }];
  const names = ["list_files", "search_files", "read_file", "write_file", "run_tests"];
  for (let i = 0; i < turns; i++) {
    const name = names[i % names.length]!;
    msgs.push({ role: "assistant", content: null, toolCalls: [{ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(name === "run_tests" ? {} : { path: `src/f${i}.mjs` }) } }] });
    msgs.push({ role: "tool", toolCallId: `c${i}`, content: name === "run_tests" ? "TESTS FAILED (exit 1)\nnot ok 1 - checkout\n" : code.repeat(Math.ceil(toolOutputChars / code.length)).slice(0, toolOutputChars) });
  }
  return msgs;
}

const inputs: { name: string; request: RoutingRequest }[] = [];
for (const [ver, sys, tools] of [["v1", AGENT_SYSTEM_PROMPT, AGENT_TOOLS], ["v2", AGENT_SYSTEM_PROMPT_V2, AGENT_TOOLS_V2]] as const) {
  for (const t of loadTasks(ver)) {
    const messages: ChatMessage[] = t.kind === "agent" ? [{ role: "system", content: sys }, { role: "user", content: t.renderedPrompt }] : [{ role: "user", content: t.renderedPrompt }];
    inputs.push({ name: `${ver}:${t.id}`, request: { requestId: "req_o", messages, stream: true, constraints: {}, ...(t.kind === "agent" ? { tools: tools as unknown as ToolDefinition[] } : {}) } });
  }
}
inputs.push({ name: "synthetic:agent-12-turns", request: { requestId: "req_o", messages: agentHistory(12, 2_000), stream: true, constraints: {}, tools: AGENT_TOOLS_V2 as unknown as ToolDefinition[] } });
inputs.push({ name: "synthetic:agent-40-turns (~120K chars)", request: { requestId: "req_o", messages: agentHistory(40, 3_000), stream: true, constraints: {}, tools: AGENT_TOOLS_V2 as unknown as ToolDefinition[] } });

const sessionCfg = { ...cfg.session, enabled: true };
const newManager = (store: SessionStore = new InMemorySessionStore()) => new SessionManager({ store, config: sessionCfg, logger });
const beginOpts = { strategy: "balanced", affinity: "adaptive" as const, constraintNames: [] };
const turn = (model: string, i: number) => ({
  mode: "intelligent" as const, model, provider: "nvidia-nim", ok: i % 9 !== 0, errorCode: i % 9 === 0 ? "upstream_error" : null, disconnected: false,
  latencyMs: 2000 + (i % 7) * 300, inputTokens: 3000, outputTokens: 400, reasoningTokens: null, toolCalls: 1, fallbacks: 0, phase: null, action: "retain" as const,
});

/** A session with `turns` completed turns on `model`. */
async function warmSession(mgr: SessionManager, id: string, model: string, turns: number): Promise<void> {
  for (let i = 0; i < turns; i++) {
    const b = await mgr.begin({ id, source: "routy_header" }, beginOpts);
    if (!b.ok) throw new Error(b.reason);
    if (i === 0) mgr.commit(b.lease, { action: "initial", model, provider: "nvidia-nim", complexity: "medium" });
    mgr.recordTurn(b.lease, turn(model, i + 1));
    mgr.release(b.lease);
  }
}

const stat = (xs: number[]) => ({ n: xs.length, p50: percentile(xs, 0.5)!, p95: percentile(xs, 0.95)!, p99: percentile(xs, 0.99)!, max: Math.max(...xs) });

async function main() {
  const opts = { mode: "intelligent" as const, strategy: "balanced", decisionId: "rd_o" };
  const mgr = newManager();
  const anchor = (await engine.decide(inputs.at(-2)!.request, opts)).selectedModel;
  await warmSession(mgr, "overhead-ctx", anchor, 6);
  const peekLease = async (): Promise<SessionLease> => {
    const s = (await mgr.peek("overhead-ctx"))!;
    return { ref: { id: s.sessionId, source: "routy_header" }, state: s, requestNumber: s.requestCount + 1, revivedFrom: null, finished: true };
  };
  const ctx = buildSessionContext(await peekLease(), "adaptive");

  // Warm-up.
  for (let i = 0; i < 30; i++) for (const inp of inputs) {
    await engine.decide(inp.request, opts);
    await engine.decide({ ...inp.request, session: ctx }, opts);
  }

  // 1. decide() with vs without session context (interleaved per iteration to cancel drift).
  const per = Math.max(10, Math.ceil(iterations / inputs.length));
  const without: number[] = [];
  const withCtx: number[] = [];
  const perInput: { name: string; withoutP95: number; withP95: number; action: string }[] = [];
  for (const inp of inputs) {
    const a: number[] = [];
    const b: number[] = [];
    let action = "";
    for (let i = 0; i < per; i++) {
      let t0 = performance.now();
      await engine.decide(inp.request, opts);
      a.push(performance.now() - t0);
      t0 = performance.now();
      const d = await engine.decide({ ...inp.request, session: ctx }, opts);
      b.push(performance.now() - t0);
      action = d.session?.action ?? "";
    }
    without.push(...a);
    withCtx.push(...b);
    perInput.push({ name: inp.name, withoutP95: percentile(a, 0.95)!, withP95: percentile(b, 0.95)!, action });
  }

  // 2. Session path around decide() (cache hit, in-memory store): everything except decide itself.
  const pathMs: number[] = [];
  const pathMgr = newManager();
  await warmSession(pathMgr, "overhead-path", anchor, 3);
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    const b = await pathMgr.begin({ id: "overhead-path", source: "routy_header" }, beginOpts);
    if (!b.ok) throw new Error(b.reason);
    await pathMgr.withLock("overhead-path", async () => {
      buildSessionContext(b.lease, "adaptive");
      pathMgr.commit(b.lease, { action: "retain", model: anchor, provider: "nvidia-nim", complexity: "medium" });
    });
    pathMgr.recordTurn(b.lease, turn(anchor, i));
    pathMgr.release(b.lease);
    pathMs.push(performance.now() - t0);
  }
  await pathMgr.flush();

  // 3. Cache miss from PostgreSQL.
  let pg: (ReturnType<typeof stat> & { unavailable: number; coldConnectMs: number }) | { skipped: string } = { skipped: "DATABASE_URL not set" };
  const url = process.env["DATABASE_URL"];
  if (url) {
    const { createDatabase } = await import("../src/database/client.js");
    const { PostgresSessionStore } = await import("../src/core/sessions/session-store.postgres.js");
    const db = createDatabase(url, { max: 4 });
    try {
      // Cold-pool note: the very first query opens a connection and can exceed lookupTimeoutMs
      // (that request routes per request). Measure it, then measure warm lookups.
      const tc = performance.now();
      await db.sql`select 1`;
      const coldConnectMs = performance.now() - tc;
      const store = new PostgresSessionStore(db);
      const writer = newManager(store);
      const N = 200;
      for (let i = 0; i < N; i++) await warmSession(writer, `overhead-pg-${i}`, anchor, 1);
      await writer.flush();
      const reader = newManager(store); // empty cache: every begin is a store read
      const xs: number[] = [];
      let unavailable = 0;
      for (let i = 0; i < N; i++) {
        const t0 = performance.now();
        const b = await reader.begin({ id: `overhead-pg-${i}`, source: "routy_header" }, beginOpts);
        xs.push(performance.now() - t0);
        if (!b.ok) unavailable++;
        else reader.release(b.lease);
      }
      await reader.flush();
      pg = { ...stat(xs), unavailable, coldConnectMs };
    } finally {
      await db.sql`delete from routing_sessions where session_id like 'overhead-%'`;
      await db.close();
    }
  }

  // 4. Contention: 200 sessions x 10 concurrent requests each, all at once.
  const conMgr = newManager();
  const S = 200;
  const K = 10;
  const conMs: number[] = [];
  const t0all = performance.now();
  await Promise.all(
    Array.from({ length: S * K }, async (_, j) => {
      const id = `overhead-con-${j % S}`;
      const t0 = performance.now();
      const b = await conMgr.begin({ id, source: "routy_header" }, beginOpts);
      if (!b.ok) throw new Error(b.reason);
      await conMgr.withLock(id, async () => {
        const c = buildSessionContext(b.lease, "adaptive");
        const d = await engine.decide({ ...inputs[j % inputs.length]!.request, session: c }, opts);
        if (d.session?.commit) conMgr.commit(b.lease, { action: d.session.action, model: d.selectedModel, provider: d.selectedProvider, complexity: d.complexity });
      });
      conMs.push(performance.now() - t0);
      conMgr.recordTurn(b.lease, turn(anchor, j));
      conMgr.release(b.lease);
    }),
  );
  const conWall = performance.now() - t0all;
  await conMgr.flush();
  const conSessions = await Promise.all(Array.from({ length: S }, (_, i) => conMgr.peek(`overhead-con-${i}`)));
  const consistent = conSessions.every((s) => s && s.requestCount === K && s.completedCount === K);

  const w = stat(without);
  const s = stat(withCtx);
  const p = stat(pathMs);
  const summary = {
    decideWithout: w,
    decideWithSession: s,
    decideAddedP95Ms: s.p95 - w.p95,
    sessionPath: p,
    totalSessionOverheadP95Ms: s.p95 - w.p95 + p.p95,
    postgresCacheMiss: pg,
    contention: { requests: S * K, sessions: S, perRequest: stat(conMs), wallMs: conWall, throughputPerSec: (S * K) / (conWall / 1000), aggregatesConsistent: consistent },
    targetP95Ms: 10,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    generatedAt: new Date().toISOString(),
  };
  const f = (x: number) => x.toFixed(3);
  const pgLine = "skipped" in pg ? `skipped (${pg.skipped})` : `p50 ${f(pg.p50)} ms, p95 ${f(pg.p95)} ms, max ${f(pg.max)} ms over ${pg.n} lookups (${pg.unavailable} fell back to request-level); first connection on a cold pool took ${f(pg.coldConnectMs)} ms, which can exceed the lookup timeout for the first request after startup`;
  const md = [
    "# Session-aware routing overhead",
    "",
    `In-process, ${summary.platform}, Node ${summary.node}. No network or provider calls (except the PostgreSQL lookup section).`,
    "",
    `**Session overhead on a cache hit: decide() ${summary.decideAddedP95Ms >= 0 ? "+" : ""}${f(summary.decideAddedP95Ms)} ms at p95 (within noise), plus the session path (begin, lock, context, commit, record, release) at p95 ${f(p.p95)} ms. Total ${f(summary.totalSessionOverheadP95Ms)} ms at p95** (target: < 10 ms p95; measured, not guaranteed).`,
    "",
    "| Measurement | n | p50 ms | p95 ms | p99 ms | max ms |",
    "|---|---|---|---|---|---|",
    `| decide() without session | ${w.n} | ${f(w.p50)} | ${f(w.p95)} | ${f(w.p99)} | ${f(w.max)} |`,
    `| decide() with session context (adaptive) | ${s.n} | ${f(s.p50)} | ${f(s.p95)} | ${f(s.p99)} | ${f(s.max)} |`,
    `| session path excluding decide (cache hit) | ${p.n} | ${f(p.p50)} | ${f(p.p95)} | ${f(p.p99)} | ${f(p.max)} |`,
    `| burst: ${S * K} requests submitted at once (${S} sessions × ${K}), begin + lock + decide + commit; latency = single-thread queueing behind the whole burst | ${summary.contention.perRequest.n} | ${f(summary.contention.perRequest.p50)} | ${f(summary.contention.perRequest.p95)} | ${f(summary.contention.perRequest.p99)} | ${f(summary.contention.perRequest.max)} |`,
    "",
    `- PostgreSQL cache miss (begin with an empty cache, one indexed read): ${pgLine}. Bounded by session.lookupTimeoutMs (${sessionCfg.lookupTimeoutMs} ms); a timeout falls back to request-level routing.`,
    `- Contention: ${S * K} requests in ${f(conWall)} ms (${summary.contention.throughputPerSec.toFixed(0)} req/s through the session path); aggregates consistent after flush: ${consistent}. The burst row's latency is dominated by the event loop working through all ${S * K} submissions (CPU time of the whole burst), not by per-session locking; use the throughput figure, not that latency, to judge capacity.`,
    "",
    "| Input | decide p95 without | decide p95 with session | Session action |",
    "|---|---|---|---|",
    ...perInput.map((x) => `| ${x.name} | ${f(x.withoutP95)} | ${f(x.withP95)} | ${x.action} |`),
    "",
  ].join("\n");
  const outDir = join(BENCH_ROOT, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-session-overhead`);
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
