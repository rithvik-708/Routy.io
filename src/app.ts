import { ConfigError } from "./config/env.js";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { createAuthHook, StaticKeyAuthenticator, type Authenticator } from "./api/middleware/authentication.js";
import { registerErrorHandling } from "./api/middleware/error-handler.js";
import { notFoundRoute } from "./utils/errors.js";
import { CloudInference } from "./cloud/cloud-inference.js";
import { ProjectStats } from "./cloud/project-stats.js";
import { TenantRouting } from "./cloud/tenant-routing.js";
import type { TenantRuntime } from "./cloud/tenant-runtime.js";
import type { UsageCounter } from "./cloud/usage-counter.js";
import { registerInternalRoutes } from "./api/routes/internal.js";
import type { CloudAnalyticsService } from "./analytics/cloud-analytics.service.js";
import { registerCloudModelsRoutes, registerCloudProxyRoute } from "./api/routes/cloud.js";
import { genCloudRequestId, genRequestId, REQUEST_ID_HEADER } from "./api/middleware/request-id.js";
import { registerChatCompletionsRoute } from "./api/routes/chat-completions.js";
import { registerAnthropicMessagesRoutes } from "./api/routes/anthropic-messages.js";
import { registerResponsesRoutes } from "./api/routes/responses.js";
import { registerHealthRoutes } from "./api/routes/health.js";
import { registerModelsRoutes } from "./api/routes/models.js";
import { registerRoutingAnalyticsRoutes } from "./api/routes/routing-analytics.js";
import { registerRoutingExplainRoute, registerRoutingInfoRoutes } from "./api/routes/routing.js";
import { registerSessionLifecycleRoutes } from "./api/routes/sessions.js";
import { registerSessionAnalyticsRoutes, registerSessionExplainRoute } from "./api/routes/session-analytics.js";
import type { SessionAnalyticsService } from "./analytics/session-analytics.service.js";
import { SessionManager } from "./core/sessions/session-manager.js";
import { InMemorySessionStore, type SessionStore } from "./core/sessions/session-store.js";
import type { RoutingAnalyticsService } from "./analytics/routing-analytics.service.js";
import { DisabledResearchPredictor } from "./core/routing/prediction/research-model.adapter.js";
import type { RoutingPredictor } from "./core/routing/prediction/prediction.types.js";
import { QualityStore, type LiveCount, type QualityScoresFile } from "./core/routing/quality/quality-store.js";
import { ModelJudge, ProviderAnswerer, QualityChecker, type QualityAnswerer, type QualityCheckSink, type QualityJudge } from "./core/routing/quality/quality-checker.js";
import { JUDGE_RUBRIC_VERSION } from "./audit/replay/scoring.js";
import { priceTokens } from "./pricing/cost-calculator.js";
import { registerQualityRoute } from "./api/routes/quality.js";
import { replaySeedCounts } from "./core/routing/quality/replay-seed.js";
import { parseRoutingConfig, type RoutingConfig, type RoutingConfigInput } from "./core/routing/routing.config.js";
import { RoutingEngine } from "./core/routing/routing.engine.js";
import { RoutingService } from "./core/routing/routing.service.js";
import { InMemoryRoutingStats, type RoutingStatsSource } from "./core/routing/stats/routing-stats.js";
import { LogRoutingTelemetrySink, RoutingTelemetryService, type RoutingTelemetrySink } from "./observability/routing-telemetry.service.js";
import { InferenceService } from "./core/inference/inference.service.js";
import { ModelRegistry } from "./core/models/model-registry.js";
import type { ModelConfigInput } from "./core/models/model.types.js";
import { ProviderHealthTracker } from "./core/providers/health-tracker.js";
import type { ProviderRegistry } from "./core/providers/provider-registry.js";
import type { Logger } from "./observability/logger.js";
import { TelemetryService, type TelemetrySink } from "./observability/telemetry.service.js";
import type { SpendGuard } from "./core/limits/spend-guard.js";

export const ROUTY_VERSION = "0.1.0";

export interface AppOptions {
  logger: Logger;
  routyApiKey: string;
  /** Overrides the static-key authenticator (cloud mode: the tenant-key one). */
  authenticator?: Authenticator;
  /**
   * ROUTY_MODE=cloud: tenants share this gateway, so the global routes (provider probes,
   * analytics, routing explain/info/quality, session lifecycle) are not registered and answer 404.
   */
  cloud?: boolean;
  /** Routy Cloud: tenants' credentials and provider instances (required for cloud inference). */
  tenants?: TenantRuntime;
  /** Routy Cloud: daily usage, limits and spend caps (required with `tenants`; flushed on close). */
  usage?: UsageCounter;
  /** Routy Cloud: the dashboard's API under /internal/v1 (contract C12) and its token. */
  internalApi?: { token: string; analytics: CloudAnalyticsService };
  /** Routy Cloud: one project's routing statistics (Postgres in production). Default: kept in memory, per project. */
  projectStats?: (projectId: string) => RoutingStatsSource;
  /** Routy Cloud: longest wait for a proxied request's response headers (REQUEST_TIMEOUT_MS). */
  cloudProxyTimeoutMs?: number;
  /** Routy Cloud: GET /health's database check (select 1 within 2 s). */
  cloudDatabaseCheck?: () => Promise<boolean>;
  providers: ProviderRegistry;
  models: ModelConfigInput[];
  telemetrySink: TelemetrySink;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  logRequestContent?: boolean;
  /** Max request body in bytes; coding agents send large contexts. */
  bodyLimit?: number;
  /** Streaming: longest wait for the first data event before the response opens anyway (the server uses firstDataHoldMsFor: past every per-model first-byte limit). */
  firstDataHoldMs?: number;
  /** On close, the longest wait for pending telemetry and session writes. */
  shutdownFlushMs?: number | (() => number);
  /** Streaming: longest wait for a client that stopped reading before its connection is dropped. */
  clientStallMs?: number;
  /** Telemetry writes in flight at most (TELEMETRY_MAX_PENDING). */
  telemetryMaxPending?: number;

  // ---- Phase 2: routing (all optional; defaults keep Phase 1 behaviour for explicit models) ----
  /** Routing configuration (config/routing.json). Defaults apply when omitted. */
  routing?: RoutingConfigInput | RoutingConfig;
  /** Benchmark-dev quality scores (config/quality-scores.json), if generated. */
  qualityScores?: QualityScoresFile | null;
  predictor?: RoutingPredictor;
  routingTelemetrySink?: RoutingTelemetrySink;
  routingStats?: RoutingStatsSource;
  /** Required for /v1/routing/explain and analytics when set; otherwise ROUTY_API_KEY is used. */
  adminApiKey?: string;
  analytics?: RoutingAnalyticsService | null;

  // ---- Phase 3: sessions ----
  /** Session persistence (Postgres in production). Defaults to an in-memory store. */
  sessionStore?: SessionStore;
  sessionAnalytics?: SessionAnalyticsService | null;

  // ---- Safety ----
  /** ROUTY_DAILY_SPEND_CAP_USD: 429 once today's estimated spend reaches it. */
  spendGuard?: SpendGuard;
  /** ROUTY_PASSTHROUGH: every request in fixed mode on the model it names. */
  passthrough?: boolean;

  // ---- Live quality checks (routing.quality.live, #139) ----
  /** Where check results go (Postgres in production) and, if it can, where startup counts come from. */
  qualityCheckSink?: QualityCheckSink & { loadCounts?(days: number, rubricVersion: string): Promise<LiveCount[]> };
  /** Test overrides; by default the baseline and the judge are called through the providers. */
  qualityBaseline?: QualityAnswerer;
  qualityJudge?: QualityJudge;
  qualityDraw?: (requestId: string) => number;
  /** QUALITY_SEED_REPLAY_PATH: an audit replay.json whose judged rows seed the live counts. */
  qualitySeedReplayPath?: string;
}

export interface RoutyApp {
  app: FastifyInstance;
  telemetry: TelemetryService;
  health: ProviderHealthTracker;
  models: ModelRegistry;
  modelHealth: ProviderHealthTracker;
  routing: RoutingService;
  routingTelemetry: RoutingTelemetryService;
  routingStats: RoutingStatsSource;
  sessions: SessionManager;
  quality: QualityStore;
  /** Null unless routing.quality.live.enabled. */
  qualityChecker: QualityChecker | null;
  /** End every in-flight request now (graceful shutdown past its drain deadline): streams end with an in-band error. */
  abortInFlight(): void;
}

/** Startup checks that tie routing config to the model registry. Throws on misconfiguration. */
function validateRouting(cfg: RoutingConfig, models: ModelRegistry, predictor: RoutingPredictor, logger: Logger): void {
  for (const id of cfg.autoModelIds) {
    if (models.find(id)) throw new Error(`Routing auto model id '${id}' collides with a model id or alias in the model configuration`);
  }
  if (cfg.safeDefaultModel && !models.find(cfg.safeDefaultModel)) {
    throw new Error(`routing.safeDefaultModel '${cfg.safeDefaultModel}' is not a configured model`);
  }
  if (cfg.defaultStrategy === "cheapest") {
    const rankable = models.listAll().filter((m) => m.enabled && (m.pricing !== null || cfg.models[m.id]?.relativeCost !== undefined));
    if (rankable.length === 0) {
      throw new Error(
        "routing.defaultStrategy is 'cheapest' but no enabled model has verified pricing (config/models.json) or a declared relativeCost (routing config models.<id>.relativeCost): every request would be refused",
      );
    }
  }
  if (cfg.defaultStrategy === "research" && !predictor.enabled) {
    throw new Error("routing.defaultStrategy is 'research' but no research predictor is configured (RESEARCH_PREDICTOR_URL)");
  }
  for (const id of Object.keys(cfg.models)) {
    if (!models.find(id)) logger.warn({ model: id }, "routing config references an unknown model");
  }
  warnIfBalancedHasNoCostSignal(cfg, models, logger);
}

/**
 * Balanced routing without any cost signal ranks on quality, latency and reliability
 * only, so `auto` tends to send every request (one-word answers included) to the
 * best-quality model (R-44). Not an error: it is a valid configuration, but rarely the
 * intended one.
 */
export function warnIfBalancedHasNoCostSignal(cfg: RoutingConfig, models: ModelRegistry, logger: Logger): void {
  if (!cfg.enabled) return;
  const balancedReachable = cfg.defaultStrategy === "balanced" || (cfg.policy.allowClientStrategy && cfg.policy.allowedStrategies.includes("balanced"));
  if (!balancedReachable) return;
  const enabled = models.listAll().filter((m) => m.enabled);
  if (enabled.length < 2) return;
  const withCost = enabled.filter((m) => m.pricing !== null || cfg.models[m.id]?.relativeCost !== undefined);
  if (withCost.length > 0) return;
  logger.warn(
    { models: enabled.map((m) => m.id) },
    "balanced routing has no cost signal: no enabled model has verified pricing (config/models.json) or a declared relativeCost (routing config models.<id>.relativeCost), so its cost term is dropped and cheap requests are not steered to cheaper models",
  );
}

/** Routy Cloud: provider and model health entries remembered at most. */
const CLOUD_HEALTH_TARGETS = 50_000;

/** Days of quality_checks loaded into the quality store at startup. */
const QUALITY_SEED_DAYS = 30;

async function createQualityChecker(opts: AppOptions, cfg: RoutingConfig, models: ModelRegistry, store: QualityStore, spendGuard: SpendGuard | undefined): Promise<QualityChecker | null> {
  const live = cfg.quality.live;
  if (!live.enabled) return null;
  for (const [key, id] of [["baselineModel", live.baselineModel], ["judgeModel", live.judgeModel]] as const) {
    if (!id || !models.find(id)) throw new ConfigError(`routing.quality.live.${key} '${id ?? ""}' is not a configured model`);
  }
  if (opts.qualityCheckSink?.loadCounts) {
    try {
      for (const c of await opts.qualityCheckSink.loadCounts(QUALITY_SEED_DAYS, JUDGE_RUBRIC_VERSION)) store.addLive(c.modelId, c.category, c.passed, c.total);
    } catch (err) {
      opts.logger.warn({ err: err instanceof Error ? err.message : String(err) }, "could not load past quality checks; starting from none");
    }
  }
  if (opts.qualitySeedReplayPath) {
    const { counts, skipped } = replaySeedCounts(opts.qualitySeedReplayPath, models.listAll(), live.passScore);
    for (const c of counts) store.addLive(c.modelId, c.category, c.passed, c.total);
    opts.logger.info({ models: counts.length, skipped }, "live quality seeded from the audit replay");
  }
  const answerer = new ProviderAnswerer(models, opts.providers, (model, u) => {
    if (!spendGuard || !model.pricing || u.inputTokens === null || u.outputTokens === null) return;
    spendGuard.add(priceTokens({ inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedInputTokens: u.cachedInputTokens, cacheWriteInputTokens: u.cacheWriteInputTokens }, model.pricing).usd);
  });
  return new QualityChecker({
    config: live,
    store,
    baseline: opts.qualityBaseline ?? answerer,
    judge: opts.qualityJudge ?? new ModelJudge(answerer, live.judgeModel!),
    sink: opts.qualityCheckSink,
    logger: opts.logger,
    ...(opts.qualityDraw ? { draw: opts.qualityDraw } : {}),
  });
}

export async function buildApp(opts: AppOptions): Promise<RoutyApp> {
  const startedAt = Date.now();
  const app = Fastify({
    // pino.Logger and FastifyBaseLogger differ only in optional typing details.
    loggerInstance: opts.logger as unknown as FastifyBaseLogger,
    genReqId: opts.cloud ? genCloudRequestId : genRequestId,
    bodyLimit: opts.bodyLimit ?? 20 * 1024 * 1024,
  });

  // Cloud keys are per credential (and model names clients choose): bounded.
  const maxTargets = opts.cloud ? CLOUD_HEALTH_TARGETS : Infinity;
  const health = new ProviderHealthTracker(undefined, undefined, maxTargets);
  for (const id of opts.providers.ids()) health.register(id);
  const modelHealth = new ProviderHealthTracker(undefined, undefined, maxTargets);
  const models = new ModelRegistry(opts.models, (providerId) => opts.providers.has(providerId));
  const telemetry = new TelemetryService(opts.telemetrySink, opts.logger, opts.telemetryMaxPending);
  const spendGuard = opts.spendGuard;
  if (spendGuard) telemetry.addObserver((t) => spendGuard.add((t.estimatedCostUsd ?? 0) + (t.discardedAttemptsCostUsd ?? 0) || null));
  const shutdown = new AbortController();
  const inference = new InferenceService({
    models,
    providers: opts.providers,
    health,
    modelHealth,
    logger: opts.logger,
    maxRetries: opts.maxRetries ?? 0,
    retryBaseDelayMs: opts.retryBaseDelayMs ?? 250,
  });
  const authenticate = createAuthHook(opts.authenticator ?? new StaticKeyAuthenticator(opts.routyApiKey));
  const adminAuthenticate = opts.adminApiKey ? createAuthHook(new StaticKeyAuthenticator(opts.adminApiKey)) : authenticate;

  const routingConfig = parseRoutingConfig(opts.routing ?? {});
  const predictor = opts.predictor ?? new DisabledResearchPredictor();
  validateRouting(routingConfig, models, predictor, opts.logger);
  // Documents only travel on the native Anthropic provider; any other would drop them (#136).
  for (const m of models.listAll()) {
    const p = opts.providers.get(m.providerId);
    if (m.capabilities.documents && p && p.kind !== "anthropic") {
      throw new ConfigError(`Model '${m.id}' has capabilities.documents, but its provider '${m.providerId}' is '${p.kind}': documents need a provider of kind "anthropic".`);
    }
  }
  const inMemoryStats = () =>
    new InMemoryRoutingStats(routingConfig.stats.inMemoryWindowSize, routingConfig.stats.windowHours, {
      recentWindowHours: routingConfig.stats.recentWindowHours,
      minRebuildMs: routingConfig.stats.inMemoryRebuildMs,
      minSamples: routingConfig.stats.minSamples,
    });
  const routingStats = opts.routingStats ?? inMemoryStats();
  const quality = new QualityStore(opts.qualityScores ?? null, routingConfig.quality, routingConfig.models);
  const routingTelemetry = new RoutingTelemetryService(opts.routingTelemetrySink ?? new LogRoutingTelemetrySink(opts.logger), opts.logger, opts.telemetryMaxPending);
  const engine = new RoutingEngine({
    config: routingConfig,
    models,
    providerHealth: health,
    modelHealth,
    stats: routingStats,
    quality,
    predictor,
    isProviderAvailable: (id) => opts.providers.has(id),
  });
  const sessions = new SessionManager({ store: opts.sessionStore ?? new InMemorySessionStore(), config: routingConfig.session, logger: opts.logger });
  const routing = new RoutingService({ engine, models, telemetry: routingTelemetry, stats: routingStats, logger: opts.logger, sessions });
  const qualityChecker = await createQualityChecker(opts, routingConfig, models, quality, spendGuard);
  routingStats.start();
  sessions.start();

  // Routy Cloud: the same engine per tenant, over its own models, keys, health and statistics.
  let cloudInference: CloudInference | undefined;
  let projectStats: ProjectStats | undefined;
  if (opts.cloud && opts.tenants) {
    if (!opts.usage) throw new Error("cloud mode needs a usage counter");
    projectStats = new ProjectStats(opts.projectStats ?? inMemoryStats);
    const tenantRouting = new TenantRouting({
      config: routingConfig,
      catalogue: opts.tenants.catalogue,
      health,
      modelHealth,
      stats: projectStats,
      qualityScores: opts.qualityScores ?? null,
      predictor,
      telemetry: routingTelemetry,
      sessions,
      logger: opts.logger,
    });
    cloudInference = new CloudInference({ tenants: opts.tenants, routing: tenantRouting, usage: opts.usage, killSwitch: (opts.passthrough ?? false) || !routingConfig.enabled });
  }

  for (const m of models.listAll()) {
    if (!models.isServable(m)) {
      opts.logger.info(
        { model: m.id, providerId: m.providerId, enabled: m.enabled },
        m.enabled ? "model hidden: provider not configured" : "model disabled",
      );
    }
  }

  registerErrorHandling(app);
  app.addHook("onSend", async (request, reply) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
  });

  registerHealthRoutes(app, {
    providers: opts.providers,
    health,
    models,
    telemetry,
    startedAt,
    version: ROUTY_VERSION,
    authenticate,
    providerHealthRoute: !opts.cloud,
    ...(opts.cloud && opts.cloudDatabaseCheck ? { cloudDatabaseCheck: opts.cloudDatabaseCheck } : {}),
  });

  if (opts.cloud) {
    // Explicit 404s (contract C11.2) rather than "not registered": a later catch-all for other
    // /v1/* paths (proxied to the tenant's provider) must never take these.
    const notFound = async (request: { method: string; url: string }) => {
      throw notFoundRoute(request.method, request.url);
    };
    for (const path of ["/health/providers", "/v1/routing", "/v1/routing/*", "/v1/analytics", "/v1/analytics/*"]) app.all(path, notFound);
  }

  if (opts.cloud && opts.tenants && opts.internalApi) await registerInternalRoutes(app, { ...opts.internalApi, catalogue: opts.tenants.catalogue });

  await app.register(async (v1) => {
    v1.addHook("preHandler", authenticate);
    if (opts.cloud && opts.tenants) {
      registerCloudModelsRoutes(v1, { tenants: opts.tenants, startedAt });
      // Its own plugin: it replaces the body parsers (bodies stream upstream unread).
      const { tenants, usage } = opts;
      await v1.register(async (proxy) =>
        registerCloudProxyRoute(proxy, { tenants, usage: usage!, timeoutMs: opts.cloudProxyTimeoutMs ?? 60_000 }),
      );
    } else {
      registerModelsRoutes(v1, { models, startedAt, autoModelIds: routingConfig.enabled ? routingConfig.autoModelIds : [] });
    }
    const inferenceDeps = {
      inference,
      telemetry,
      logRequestContent: opts.logRequestContent ?? false,
      ...(qualityChecker ? { qualityChecker } : {}),
      routing,
      ...(spendGuard ? { spendGuard } : {}),
      passthrough: opts.passthrough ?? false,
      ...(cloudInference ? { cloud: cloudInference } : {}),
      shutdownSignal: shutdown.signal,
      ...(opts.firstDataHoldMs !== undefined ? { firstDataHoldMs: opts.firstDataHoldMs } : {}),
      ...(opts.clientStallMs !== undefined ? { clientStallMs: opts.clientStallMs } : {}),
    };
    registerChatCompletionsRoute(v1, inferenceDeps);
    registerAnthropicMessagesRoutes(v1, inferenceDeps);
    registerResponsesRoutes(v1, inferenceDeps);
    if (opts.cloud) return;
    registerRoutingInfoRoutes(v1, { routing, models, quality, stats: routingStats, modelHealth });
    registerSessionLifecycleRoutes(v1, { sessions: routingConfig.session.enabled ? sessions : null });
  });

  // Internal endpoints: admin key when configured. Not in cloud mode (global data).
  if (!opts.cloud) await app.register(async (admin) => {
    admin.addHook("preHandler", adminAuthenticate);
    registerRoutingExplainRoute(admin, { routing, models, quality, stats: routingStats, modelHealth });
    registerRoutingAnalyticsRoutes(admin, { analytics: opts.analytics ?? null });
    registerSessionAnalyticsRoutes(admin, { analytics: opts.sessionAnalytics ?? null });
    registerSessionExplainRoute(admin, { routing });
    registerQualityRoute(admin, { quality, checker: qualityChecker, config: routingConfig.quality.live });
  });

  // Bounded: a stuck database must not hold the process open on shutdown.
  app.addHook("onClose", async () => {
    const budget = opts.shutdownFlushMs ?? 5_000;
    const flushMs = Math.max(0, typeof budget === "function" ? budget() : budget);
    let timer: NodeJS.Timeout | undefined;
    const flushed = (async () => {
      qualityChecker?.stop();
      // First: counts are what limits and caps are decided on.
      await opts.usage?.stop();
      await routingStats.stop();
      await projectStats?.stop();
      await telemetry.flush();
      await routingTelemetry.flush();
      await sessions.stop();
    })();
    const timedOut = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), flushMs)));
    const r = await Promise.race([flushed.then(() => "done" as const), timedOut]).finally(() => clearTimeout(timer));
    if (r === "timeout") opts.logger.warn({ flushMs }, "shutdown: pending telemetry/session writes not flushed in time");
  });

  /** Grace after ending in-flight work before every remaining connection is closed. */
  const FORCE_CLOSE_AFTER_MS = 1_000;
  const abortInFlight = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort(new Error("server shutting down"));
    // Chat requests end on the signal (streams get their in-band error first). Any other
    // request still open (a slow analytics query, an admin call) would hold app.close() until
    // the hard deadline, so after a short grace every remaining connection is closed.
    const force = setTimeout(() => app.server.closeAllConnections(), FORCE_CLOSE_AFTER_MS);
    force.unref();
  };
  return { app, telemetry, health, models, modelHealth, routing, routingTelemetry, routingStats, sessions, quality, qualityChecker, abortInFlight };
}
