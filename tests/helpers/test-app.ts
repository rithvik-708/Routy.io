import type { AddressInfo } from "node:net";
import { pino } from "pino";
import { buildApp, type AppOptions, type RoutyApp } from "../../src/app.js";
import type { ModelConfigInput } from "../../src/core/models/model.types.js";
import { NvidiaNimProvider } from "../../src/core/providers/nvidia-nim.provider.js";
import { OpenAICompatibleProvider } from "../../src/core/providers/openai-compatible.provider.js";
import { ProviderRegistry } from "../../src/core/providers/provider-registry.js";
import type { LLMProvider } from "../../src/core/providers/provider.interface.js";
import type { Logger } from "../../src/observability/logger.js";
import { InMemoryTelemetrySink, type TelemetrySink } from "../../src/observability/telemetry.service.js";
import type { RoutingAnalyticsService } from "../../src/analytics/routing-analytics.service.js";
import type { RoutingPredictor } from "../../src/core/routing/prediction/prediction.types.js";
import type { QualityScoresFile } from "../../src/core/routing/quality/quality-store.js";
import type { RoutingConfigInput } from "../../src/core/routing/routing.config.js";
import type { SpendGuard } from "../../src/core/limits/spend-guard.js";
import type { SessionStore } from "../../src/core/sessions/session-store.js";
import type { SessionAnalyticsService } from "../../src/analytics/session-analytics.service.js";
import {
  InMemoryRoutingTelemetrySink,
  type RoutingTelemetrySink,
} from "../../src/observability/routing-telemetry.service.js";

export const TEST_KEY = "routy-integration-test-key-000";

const caps = { streaming: true, toolCalling: true, jsonMode: true };

export const TEST_MODELS: ModelConfigInput[] = [
  {
    id: "nim-test",
    aliases: ["nim-alias"],
    providerId: "nvidia-nim",
    providerModelId: "meta/test-model",
    capabilities: caps,
    pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 2, currency: "USD", version: "test-v1", source: "test fixture" },
  },
  { id: "oai-test", providerId: "openai", providerModelId: "gpt-test", capabilities: caps },
  {
    id: "no-tools",
    providerId: "nvidia-nim",
    providerModelId: "meta/basic",
    capabilities: { streaming: false, toolCalling: false, jsonMode: false },
  },
  { id: "disabled-model", providerId: "nvidia-nim", providerModelId: "x", capabilities: caps, enabled: false },
  { id: "unconfigured-provider", providerId: "anthropic", providerModelId: "y", capabilities: caps },
];

export interface TestApp extends RoutyApp {
  baseUrl: string;
  sink: TelemetrySink;
  memory: InMemoryTelemetrySink | null;
  routingMemory: InMemoryRoutingTelemetrySink | null;
  close(): Promise<void>;
}

export async function startTestApp(opts: {
  upstreamUrl: string;
  sink?: TelemetrySink;
  maxRetries?: number;
  timeoutMs?: number;
  logger?: Logger;
  routing?: RoutingConfigInput;
  routingSink?: RoutingTelemetrySink;
  qualityScores?: QualityScoresFile | null;
  predictor?: RoutingPredictor;
  adminApiKey?: string;
  analytics?: RoutingAnalyticsService | null;
  models?: ModelConfigInput[];
  sessionStore?: SessionStore;
  sessionAnalytics?: SessionAnalyticsService | null;
  /** Defaults to 2 x timeoutMs, as the server uses 2 x REQUEST_TIMEOUT_MS. */
  firstDataHoldMs?: number;
  shutdownFlushMs?: number;
  spendGuard?: SpendGuard;
  passthrough?: boolean;
  /** More upstream providers, registered after nvidia-nim and openai. */
  extraProviders?: LLMProvider[];
  qualityBaseline?: AppOptions["qualityBaseline"];
  qualityJudge?: AppOptions["qualityJudge"];
  qualityDraw?: AppOptions["qualityDraw"];
  qualityCheckSink?: AppOptions["qualityCheckSink"];
}): Promise<TestApp> {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const providers = new ProviderRegistry()
    .register(new NvidiaNimProvider({ baseUrl: opts.upstreamUrl, apiKey: "nim-upstream-key-xyz", timeoutMs }))
    .register(
      new OpenAICompatibleProvider({ id: "openai", baseUrl: opts.upstreamUrl, apiKey: "oai-upstream-key-xyz", timeoutMs }),
    );
  for (const p of opts.extraProviders ?? []) providers.register(p);
  const memory = opts.sink ? null : new InMemoryTelemetrySink();
  const sink = opts.sink ?? memory!;
  const routingMemory = opts.routingSink ? null : new InMemoryRoutingTelemetrySink();
  const routy = await buildApp({
    logger: opts.logger ?? pino({ level: "silent" }),
    routyApiKey: TEST_KEY,
    providers,
    models: opts.models ?? TEST_MODELS,
    telemetrySink: sink,
    maxRetries: opts.maxRetries ?? 0,
    retryBaseDelayMs: 10,
    firstDataHoldMs: opts.firstDataHoldMs ?? timeoutMs * 2,
    ...(opts.shutdownFlushMs !== undefined ? { shutdownFlushMs: opts.shutdownFlushMs } : {}),
    // Integration tests assert on stats right after a request: no snapshot rebuild delay unless a test sets one.
    routing: { ...opts.routing, stats: { inMemoryRebuildMs: 0, ...opts.routing?.stats } },
    routingTelemetrySink: opts.routingSink ?? routingMemory!,
    ...(opts.qualityScores !== undefined ? { qualityScores: opts.qualityScores } : {}),
    ...(opts.predictor ? { predictor: opts.predictor } : {}),
    ...(opts.adminApiKey ? { adminApiKey: opts.adminApiKey } : {}),
    ...(opts.analytics !== undefined ? { analytics: opts.analytics } : {}),
    ...(opts.sessionStore ? { sessionStore: opts.sessionStore } : {}),
    ...(opts.sessionAnalytics !== undefined ? { sessionAnalytics: opts.sessionAnalytics } : {}),
    ...(opts.spendGuard ? { spendGuard: opts.spendGuard } : {}),
    ...(opts.passthrough !== undefined ? { passthrough: opts.passthrough } : {}),
    ...(opts.qualityBaseline ? { qualityBaseline: opts.qualityBaseline } : {}),
    ...(opts.qualityJudge ? { qualityJudge: opts.qualityJudge } : {}),
    ...(opts.qualityDraw ? { qualityDraw: opts.qualityDraw } : {}),
    ...(opts.qualityCheckSink ? { qualityCheckSink: opts.qualityCheckSink } : {}),
  });
  await routy.app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = routy.app.server.address() as AddressInfo;
  return {
    ...routy,
    baseUrl: `http://127.0.0.1:${port}`,
    sink,
    memory,
    routingMemory,
    close: () => routy.app.close(),
  };
}

export function post(app: TestApp, body: unknown, key: string | null = TEST_KEY, signal?: AbortSignal, headers: Record<string, string> = {}) {
  return fetch(`${app.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

/** Wait until telemetry has been recorded for in-flight requests. */
export async function settled(app: TestApp, count = 1, timeoutMs = 2_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await app.telemetry.flush();
    if (!app.memory || app.memory.records.length >= count) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Wait until routing telemetry has been recorded (decisions are written when the request finishes). */
export async function routingSettled(app: TestApp, count = 1, timeoutMs = 2_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await app.telemetry.flush();
    await app.routingTelemetry.flush();
    await app.sessions.flush();
    if (!app.routingMemory || app.routingMemory.records.length >= count) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}
