import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolDefinition } from "../../../src/core/inference/inference.types.js";
import { loadModelsFile } from "../../../src/config/models.js";
import { ModelRegistry } from "../../../src/core/models/model-registry.js";
import { ProviderHealthTracker } from "../../../src/core/providers/health-tracker.js";
import { estimateLatency, pooledPerInputTokenMs } from "../../../src/core/routing/latency/latency-estimator.js";
import { DisabledResearchPredictor } from "../../../src/core/routing/prediction/research-model.adapter.js";
import { loadQualityScoresFile, QualityStore } from "../../../src/core/routing/quality/quality-store.js";
import { loadRoutingConfigFile, parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { RoutingEngine } from "../../../src/core/routing/routing.engine.js";
import { InMemoryRoutingStats, type StatsObservation } from "../../../src/core/routing/stats/routing-stats.js";
import { makeEngine, req } from "./helpers.js";

const evalOf = (d: { candidateModels: Array<{ modelId: string }> }, id: string) => d.candidateModels.find((c) => c.modelId === id) as any;
const decide = (engine: RoutingEngine, r: ReturnType<typeof req>, constraints = {}) =>
  engine.decide({ ...r, constraints }, { mode: "intelligent", strategy: "balanced", decisionId: "rd_t" });

/** Successful agent turns of one model: TTFT = interceptMs + perTokenMs x input, then 50 tokens/s. */
function feed(stats: InMemoryRoutingStats, modelId: string, o: { interceptMs: number; perTokenMs: number; inputs: number[]; outputTokens?: number }) {
  for (const input of o.inputs) {
    const ttftMs = Math.round(o.interceptMs + o.perTokenMs * input);
    const out = o.outputTokens ?? 300;
    const generationMs = ttftMs + (out / 50) * 1000;
    const obs: StatsObservation = { modelId, success: true, providerFailure: false, latencyMs: generationMs, ttftMs, generationMs, inputTokens: input, outputTokens: out, timestamp: Date.now(), category: "code_generation", agentTurn: true };
    stats.observe(obs);
  }
}

describe("config_fallback latency grows with the prompt (R-39)", () => {
  const cfg = parseRoutingConfig({ models: { a: { fallbackLatencyMs: 5_000 }, b: { fallbackLatencyMs: 5_000, fallbackPerInputTokenMs: 0.5 } } });
  const est = (modelId: string, inputTokens: number | undefined, extra: { fallbackPerInputTokenMs?: number } = {}) =>
    estimateLatency({ modelId, expectedOutputTokens: 300, ...(inputTokens !== undefined ? { inputTokens } : {}), ...extra, stats: new InMemoryRoutingStats().snapshot(), minSamples: 5, health: "healthy", cfg });

  it("adds the default prior (0.1 ms/token) to the configured latency", () => {
    expect(est("a", 17_000)).toMatchObject({ source: "config_fallback", expectedMs: 6_700, inputTermMs: 1_700 });
    expect(est("a", 100).expectedMs).toBe(5_010);
  });

  it("prefers the model's own per-token time, then the pooled measured slope", () => {
    expect(est("b", 10_000, { fallbackPerInputTokenMs: 0.3 }).expectedMs).toBe(10_000);
    expect(est("a", 10_000, { fallbackPerInputTokenMs: 0.3 }).expectedMs).toBe(8_000);
  });

  it("stays flat without a prompt size, and with a zero prior", () => {
    expect(est("a", undefined)).toMatchObject({ expectedMs: 5_000 });
    expect(est("a", undefined).inputTermMs).toBeUndefined();
    const flat = parseRoutingConfig({ defaultFallbackPerInputTokenMs: 0 });
    expect(estimateLatency({ modelId: "x", expectedOutputTokens: 1, inputTokens: 50_000, stats: new InMemoryRoutingStats().snapshot(), minSamples: 5, health: "healthy", cfg: flat }).expectedMs).toBe(8_000);
  });

  it("pools the median slope of the measured models' prompt-size fits", () => {
    const stats = new InMemoryRoutingStats(500, 168, { minRebuildMs: 0 });
    expect(pooledPerInputTokenMs(stats.snapshot(), 5)).toBeUndefined();
    const inputs = [2_000, 4_000, 6_000, 8_000, 10_000, 12_000];
    feed(stats, "m1", { interceptMs: 500, perTokenMs: 0.2, inputs });
    feed(stats, "m2", { interceptMs: 500, perTokenMs: 0.6, inputs });
    feed(stats, "m3", { interceptMs: 500, perTokenMs: 1.0, inputs });
    expect(pooledPerInputTokenMs(stats.snapshot(), 5)).toBeCloseTo(0.6, 2);
  });
});

describe("unobserved models are never ranked faster than the measured median (R-39)", () => {
  const two = [
    { id: "seen", providerId: "p1", providerModelId: "s", capabilities: { streaming: true, toolCalling: true, jsonMode: false } },
    { id: "unseen", providerId: "p1", providerModelId: "u", capabilities: { streaming: true, toolCalling: true, jsonMode: false } },
  ];
  const config = { models: { seen: { tier: "large" }, unseen: { tier: "small", fallbackLatencyMs: 2_000 } } };

  it("raises an optimistic guess to the measured median for ranking, and records both", async () => {
    const { engine, stats } = makeEngine({ models: two, config });
    feed(stats, "seen", { interceptMs: 4_000, perTokenMs: 0, inputs: [1_000, 1_000, 1_000, 1_000, 1_000] });
    const d = await decide(engine, req("hi"));
    const seen = evalOf(d, "seen");
    const unseen = evalOf(d, "unseen");
    expect(seen.latencySource).toBe("historical");
    expect(unseen).toMatchObject({ latencySource: "config_fallback", estimatedLatencyMs: seen.estimatedLatencyMs });
    expect(unseen.latencyConfiguredMs).toBeLessThan(seen.estimatedLatencyMs);
    expect(d.reasons.join(" ")).toContain("latency without history raised");
  });

  it("leaves a pessimistic guess as it is, and changes nothing without measured candidates", async () => {
    const slow = makeEngine({ models: two, config: { models: { ...config.models, unseen: { tier: "small", fallbackLatencyMs: 60_000 } } } });
    feed(slow.stats, "seen", { interceptMs: 4_000, perTokenMs: 0, inputs: [1_000, 1_000, 1_000, 1_000, 1_000] });
    const d = await decide(slow.engine, req("hi"));
    expect(evalOf(d, "unseen").latencyConfiguredMs).toBeUndefined();
    expect(evalOf(d, "unseen").estimatedLatencyMs).toBeGreaterThan(60_000);

    const cold = await decide(makeEngine({ models: two, config }).engine, req("hi"));
    expect(evalOf(cold, "unseen").latencyConfiguredMs).toBeUndefined();
    expect(cold.reasons.join(" ")).not.toContain("latency without history raised");
  });

  it("keeps a degraded unobserved model's health penalty when raising it", async () => {
    const three = [...two, { id: "shaky", providerId: "p1", providerModelId: "k", capabilities: { streaming: true, toolCalling: true, jsonMode: false } }];
    const { engine, stats, modelHealth } = makeEngine({ models: three, config: { models: { ...config.models, shaky: { tier: "small", fallbackLatencyMs: 2_000 } } } });
    modelHealth.recordFailure("shaky", "unavailable"); // one failure: degraded, still no history
    feed(stats, "seen", { interceptMs: 4_000, perTokenMs: 0, inputs: [1_000, 1_000, 1_000, 1_000, 1_000] });
    const d = await decide(engine, req("hi"));
    const seen = evalOf(d, "seen").estimatedLatencyMs;
    expect(evalOf(d, "unseen").estimatedLatencyMs).toBe(seen);
    const shaky = evalOf(d, "shaky");
    expect(shaky.latencyConfiguredMs).toBeDefined();
    expect(shaky.estimatedLatencyMs).toBeGreaterThan(seen);
  });

  it("checks max-latency limits against the model's own estimate, not the raised one", async () => {
    const { engine, stats } = makeEngine({ models: two, config });
    feed(stats, "seen", { interceptMs: 20_000, perTokenMs: 0, inputs: [1_000, 1_000, 1_000, 1_000, 1_000] });
    const d = await decide(engine, req("hi"), { maxLatencyMs: 10_000 });
    expect(d.selectedModel).toBe("unseen");
    expect(evalOf(d, "seen").rejectionReasons).toEqual(["latency_exceeds_limit"]);
  });
});

describe("field test F2: the hard task's anchoring turn (R-39)", () => {
  // Shipped models, routing config and dev-split quality, NIM only. MiniMax has real history from
  // ~17K-token agent turns; the other models have none (as in the 2026-12-10 run).
  const models = new ModelRegistry(loadModelsFile("config/models.json"), (p) => p === "nvidia-nim");
  const cfg = loadRoutingConfigFile("config/routing.json");
  const quality = new QualityStore(loadQualityScoresFile("config/quality-scores.json"), cfg.quality, cfg.models);
  const tools: ToolDefinition[] = ["read", "write", "edit", "bash", "glob", "grep"].map((name) => ({
    type: "function",
    function: { name, description: `${name} tool. `.repeat(40), parameters: { type: "object", properties: { path: { type: "string" } } } },
  }));
  // OpenCode's system prompt (about 15K tokens) and the task.
  const messages: ChatMessage[] = [
    { role: "system", content: "You are an interactive CLI agent that helps users with software engineering tasks. ".repeat(720) },
    { role: "user", content: "Implement the library described in README.md in src/, so that the hidden tests pass. Run npm test at the end." },
  ];

  function engineWith(degraded: boolean) {
    const stats = new InMemoryRoutingStats(cfg.stats.inMemoryWindowSize, cfg.stats.windowHours, { minRebuildMs: 0 });
    // ~16.4 s per 17K-token turn on MiniMax.
    feed(stats, "nim-minimax-m3.1-flash", { interceptMs: 1_500, perTokenMs: 0.5, inputs: [14_000, 15_000, 16_000, 17_000, 18_000, 19_000] });
    const providerHealth = new ProviderHealthTracker();
    if (degraded) providerHealth.recordFailure("nvidia-nim", "unavailable");
    return new RoutingEngine({ config: cfg, models, providerHealth, modelHealth: new ProviderHealthTracker(), stats, quality, predictor: new DisabledResearchPredictor(), isProviderAvailable: (p) => p === "nvidia-nim" });
  }

  it.each([false, true])("anchors on a model with dev quality >= 0.9, not on the unobserved small model (provider degraded: %s)", async (degraded) => {
    const d = await decide(engineWith(degraded), req(messages, { tools }));
    // The field test scored this turn high; since R-42 an agent's system prompt and tool schemas
    // no longer count towards complexity, so it is medium now. The anchoring outcome must not change.
    expect(["medium", "high", "very_high"]).toContain(d.complexity);
    expect(d.selectedModel).toBe("nim-minimax-m3.1-flash");
    expect(evalOf(d, "nim-minimax-m3.1-flash").qualityScore).toBeGreaterThanOrEqual(0.9);
    const laguna = evalOf(d, "nim-laguna-xs");
    expect(laguna.latencySource).toBe("config_fallback");
    // Its own guess (with the prompt-size term) is still below MiniMax's measured estimate...
    expect(laguna.latencyConfiguredMs).toBeLessThan(evalOf(d, "nim-minimax-m3.1-flash").estimatedLatencyMs);
    // ...but it is ranked at least as slow.
    expect(laguna.estimatedLatencyMs).toBeGreaterThanOrEqual(evalOf(d, "nim-minimax-m3.1-flash").estimatedLatencyMs);
  });
});
