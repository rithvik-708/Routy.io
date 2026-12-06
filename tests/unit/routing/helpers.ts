import type { ChatMessage, ToolDefinition } from "../../../src/core/inference/inference.types.js";
import { ModelRegistry } from "../../../src/core/models/model-registry.js";
import type { ModelConfigInput } from "../../../src/core/models/model.types.js";
import { ProviderHealthTracker } from "../../../src/core/providers/health-tracker.js";
import { DisabledResearchPredictor } from "../../../src/core/routing/prediction/research-model.adapter.js";
import type { RoutingPredictor } from "../../../src/core/routing/prediction/prediction.types.js";
import { QualityStore, type QualityScoresFile } from "../../../src/core/routing/quality/quality-store.js";
import { parseRoutingConfig, type RoutingConfigInput } from "../../../src/core/routing/routing.config.js";
import { RoutingEngine } from "../../../src/core/routing/routing.engine.js";
import type { RoutingRequest } from "../../../src/core/routing/routing.types.js";
import { InMemoryRoutingStats } from "../../../src/core/routing/stats/routing-stats.js";

const caps = { streaming: true, toolCalling: true, jsonMode: false };

/** Synthetic fixture models. Prices here are TEST DATA, not real price claims. */
export const FIXTURE_MODELS: ModelConfigInput[] = [
  { id: "small", providerId: "p1", providerModelId: "s", capabilities: caps, pricing: price(0.1, 0.4) },
  { id: "medium", providerId: "p1", providerModelId: "m", capabilities: { ...caps, jsonMode: true }, pricing: price(0.5, 1.5) },
  { id: "large", providerId: "p2", providerModelId: "l", capabilities: caps, pricing: price(3, 12) },
  { id: "unpriced", providerId: "p2", providerModelId: "u", capabilities: caps },
  { id: "no-tools", providerId: "p1", providerModelId: "n", capabilities: { streaming: false, toolCalling: false, jsonMode: false } },
  { id: "off", providerId: "p1", providerModelId: "o", capabilities: caps, enabled: false },
  { id: "orphan", providerId: "p9", providerModelId: "x", capabilities: caps },
];

export function price(i: number, o: number) {
  return { inputPerMillionTokens: i, outputPerMillionTokens: o, currency: "USD" as const, version: "test", source: "test fixture" };
}

export const TIERS = {
  small: { tier: "small", fallbackLatencyMs: 2_000 },
  medium: { tier: "medium", fallbackLatencyMs: 5_000 },
  large: { tier: "large", fallbackLatencyMs: 15_000 },
  unpriced: { tier: "medium", fallbackLatencyMs: 6_000 },
};

export interface EngineFixture {
  engine: RoutingEngine;
  models: ModelRegistry;
  providerHealth: ProviderHealthTracker;
  modelHealth: ProviderHealthTracker;
  stats: InMemoryRoutingStats;
}

export function makeEngine(
  opts: {
    models?: ModelConfigInput[];
    config?: RoutingConfigInput;
    quality?: QualityScoresFile | null;
    predictor?: RoutingPredictor;
    providers?: string[];
  } = {},
): EngineFixture {
  const providers = new Set(opts.providers ?? ["p1", "p2"]);
  const models = new ModelRegistry(opts.models ?? FIXTURE_MODELS, (p) => providers.has(p));
  const cfg = parseRoutingConfig({ models: TIERS, ...(opts.config ?? {}) });
  const providerHealth = new ProviderHealthTracker();
  const modelHealth = new ProviderHealthTracker();
  const stats = new InMemoryRoutingStats();
  const engine = new RoutingEngine({
    config: cfg,
    models,
    providerHealth,
    modelHealth,
    stats,
    quality: new QualityStore(opts.quality ?? null, cfg.quality, cfg.models),
    predictor: opts.predictor ?? new DisabledResearchPredictor(),
    isProviderAvailable: (p) => providers.has(p),
  });
  return { engine, models, providerHealth, modelHealth, stats };
}

export function req(content: string | ChatMessage[], extra: Partial<RoutingRequest> = {}): RoutingRequest {
  const messages: ChatMessage[] = typeof content === "string" ? [{ role: "user", content }] : content;
  return { requestId: "req_test_0001", messages, stream: false, constraints: {}, ...extra };
}

export function tool(name: string, props: Record<string, unknown> = { path: { type: "string" } }): ToolDefinition {
  return { type: "function", function: { name, description: `${name} tool`, parameters: { type: "object", properties: props } } };
}

export const TOOLS = ["read_file", "write_file", "list_files", "run_tests", "grep", "edit"].map((n) => tool(n));
