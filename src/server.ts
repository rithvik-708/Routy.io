import { PostgresQualityCheckSink } from "./observability/quality-check.sink.js";
import { buildApp } from "./app.js";
import { ConfigError, loadEnv } from "./config/env.js";
import { firstDataHoldMsFor, loadModelsFile } from "./config/models.js";
import { applyPriceSheet, loadPriceSheet } from "./config/price-sheet.js";
import { createProviderRegistry, ProviderRegistry } from "./core/providers/provider-registry.js";
import { loadProvidersFile, type ProviderEntry } from "./config/providers.js";
import { createDatabase, type DatabaseHandle } from "./database/client.js";
import { createLogger } from "./observability/logger.js";
import { LogTelemetrySink, PostgresTelemetrySink, type TelemetrySink } from "./observability/telemetry.service.js";
import { RoutingAnalyticsService } from "./analytics/routing-analytics.service.js";
import { CloudAnalyticsService } from "./analytics/cloud-analytics.service.js";
import { SessionAnalyticsService } from "./analytics/session-analytics.service.js";
import { DisabledResearchPredictor, HttpResearchPredictor } from "./core/routing/prediction/research-model.adapter.js";
import { loadQualityScoresFile } from "./core/routing/quality/quality-store.js";
import { loadRoutingConfigFile } from "./core/routing/routing.config.js";
import type { RoutingStatsSource } from "./core/routing/stats/routing-stats.js";
import {
  LogRoutingTelemetrySink,
  PostgresRoutingTelemetrySink,
  type RoutingTelemetrySink,
} from "./observability/routing-telemetry.service.js";
import { PostgresRoutingStats } from "./observability/routing-stats.postgres.js";
import { PostgresSessionStore } from "./core/sessions/session-store.postgres.js";
import type { SessionStore } from "./core/sessions/session-store.js";
import { CloudRetention } from "./cloud/cloud-retention.js";
import { TelemetryRetention } from "./observability/telemetry-retention.js";
import { SpendGuard } from "./core/limits/spend-guard.js";
import { CloudKeyAuthenticator, PostgresKeyLookup } from "./cloud/key-authenticator.js";
import { PostgresCredentialSource, TenantRuntime } from "./cloud/tenant-runtime.js";
import { loadCatalogue, type Catalogue } from "./cloud/catalogue.js";
import { UsageCounter } from "./cloud/usage-counter.js";
import { ControlCaches, ControlListener } from "./cloud/control-notifications.js";
import { runCloudStartupChecks } from "./cloud/startup-checks.js";
import { randomBytes } from "node:crypto";

async function main() {
  let env;
  let models;
  let routing;
  let qualityScores;
  let qualityCheckSink: PostgresQualityCheckSink | undefined;
  let providerEntries: ProviderEntry[];
  let catalogue: Catalogue | null = null;
  try {
    env = loadEnv();
    // Cloud mode: providers come from tenants' saved credentials and models from the catalogue,
    // never from this process's env vars or files.
    models = env.ROUTY_MODE === "cloud" ? [] : applyPriceSheet(loadModelsFile(env.MODELS_CONFIG_PATH), loadPriceSheet(env.PRICE_SHEET_PATH));
    providerEntries = env.ROUTY_MODE !== "cloud" && env.PROVIDERS_CONFIG_PATH ? loadProvidersFile(env.PROVIDERS_CONFIG_PATH) : [];
    if (env.ROUTY_MODE === "cloud") catalogue = loadCatalogue(loadPriceSheet(env.PRICE_SHEET_PATH));
    routing = loadRoutingConfigFile(env.ROUTING_CONFIG_PATH);
    qualityScores = loadQualityScoresFile(env.QUALITY_SCORES_PATH);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`\n${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger({ level: env.LOG_LEVEL, pretty: env.LOG_PRETTY });
  const cloud = env.ROUTY_MODE === "cloud";
  let providers: ProviderRegistry;
  if (cloud) {
    providers = new ProviderRegistry();
    logger.info({ mode: "cloud", schema: env.DATABASE_SCHEMA, credentialKeyVersions: env.credentialKeys.versions(), catalogueModels: catalogue!.enabled().length }, "Routy Cloud mode");
    if (env.ignoredInCloud.auth.length > 0) {
      logger.info({ ignored: env.ignoredInCloud.auth }, "cloud mode: ignoring the static API keys; tenants authenticate with their own Routy keys");
    }
    if (env.ignoredInCloud.providers.length > 0) {
      logger.info({ ignored: env.ignoredInCloud.providers }, "cloud mode: ignoring provider env vars and files; providers come from tenants' saved credentials");
    }
  } else {
    const result = createProviderRegistry(env, providerEntries);
    providers = result.registry;
    for (const s of result.skipped) {
      logger.warn({ provider: s.id, apiKeyEnv: s.apiKeyEnv }, "provider skipped: its API key environment variable is not set");
    }
    if (providers.ids().length === 0) {
      logger.warn("no providers configured: set NVIDIA_NIM_API_KEY and/or OPENAI_API_KEY, or list providers in PROVIDERS_CONFIG_PATH");
    }
  }

  let db: DatabaseHandle | null = null;
  let retention: TelemetryRetention | CloudRetention | null = null;
  let analyticsDb: DatabaseHandle | null = null;
  let sink: TelemetrySink;
  let routingSink: RoutingTelemetrySink;
  let routingStats: RoutingStatsSource | undefined;
  let analytics: RoutingAnalyticsService | null = null;
  let sessionStore: SessionStore | undefined;
  let sessionAnalytics: SessionAnalyticsService | null = null;
  if (env.TELEMETRY_SINK === "postgres") {
    const searchPath = env.DATABASE_SCHEMA ? { searchPath: env.DATABASE_SCHEMA } : {};
    db = createDatabase(env.DATABASE_URL!, {
      max: env.DATABASE_POOL_MAX,
      statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
      applicationName: "routy",
      ...searchPath,
    });
    if (!(await db.ping(10_000))) {
      logger.fatal("cannot connect to PostgreSQL at DATABASE_URL (is it running? did you run `pnpm db:migrate`?)");
      await db.close();
      process.exit(1);
    }
    // Heavy reads (stats refresh, admin analytics) get their own small pool, so they can
    // never take every connection from request-path session lookups and writes.
    analyticsDb = createDatabase(env.DATABASE_URL!, {
      max: env.DATABASE_ANALYTICS_POOL_MAX,
      statementTimeoutMs: env.DATABASE_ANALYTICS_STATEMENT_TIMEOUT_MS,
      applicationName: "routy-analytics",
      ...searchPath,
    });
    if (cloud) {
      // The pooler must pass search_path and statement_timeout through, and this role must be
      // able to read the dashboard's control schema; otherwise refuse to start.
      const problems = await runCloudStartupChecks([
        { name: "request-path", sql: db.sql, searchPath: env.DATABASE_SCHEMA!, statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS },
        { name: "analytics", sql: analyticsDb.sql, searchPath: env.DATABASE_SCHEMA!, statementTimeoutMs: env.DATABASE_ANALYTICS_STATEMENT_TIMEOUT_MS },
      ]).catch((err: unknown) => [`database check failed: ${err instanceof Error ? err.message : String(err)}`]);
      if (problems.length > 0) {
        for (const problem of problems) logger.fatal(problem);
        await Promise.allSettled([db.close(), analyticsDb.close()]);
        await new Promise<void>((resolve) => logger.flush(() => resolve()));
        process.exit(1);
      }
    }
    // Batched telemetry writes; at most TELEMETRY_MAX_PENDING rows wait in memory.
    const batch = { maxBuffered: env.TELEMETRY_MAX_PENDING };
    sink = new PostgresTelemetrySink(db, { logger, batch });
    routingSink = new PostgresRoutingTelemetrySink(db, { logger, batch });
    // Cloud mode computes statistics per project instead (below), never across tenants.
    if (!cloud) routingStats = new PostgresRoutingStats(analyticsDb, logger, routing.stats);
    analytics = new RoutingAnalyticsService(analyticsDb);
    sessionStore = new PostgresSessionStore(db);
    qualityCheckSink = new PostgresQualityCheckSink(db);
    sessionAnalytics = new SessionAnalyticsService(analyticsDb);
    // Cloud: by plan, per project (TELEMETRY_RETENTION_DAYS is selfhosted only).
    retention = cloud ? new CloudRetention(db, logger) : new TelemetryRetention(db, logger, { retentionDays: env.TELEMETRY_RETENTION_DAYS });
  } else {
    logger.warn("TELEMETRY_SINK=log: telemetry is written to logs only, not persisted");
    sink = new LogTelemetrySink(logger);
    routingSink = new LogRoutingTelemetrySink(logger);
  }

  const predictor = env.RESEARCH_PREDICTOR_URL
    ? new HttpResearchPredictor({ url: env.RESEARCH_PREDICTOR_URL, timeoutMs: env.RESEARCH_PREDICTOR_TIMEOUT_MS, sendText: env.RESEARCH_PREDICTOR_SEND_TEXT })
    : new DisabledResearchPredictor();
  logger.info(
    {
      routing: routing.enabled,
      autoModelIds: routing.autoModelIds,
      defaultStrategy: routing.defaultStrategy,
      explicitModelMode: routing.explicitModelMode,
      qualityScores: qualityScores ? `${qualityScores.datasetVersion}/${qualityScores.split}` : "none (tier heuristics only)",
      predictor: predictor.status(),
    },
    "routing configuration",
  );

  const firstDataHoldMs = firstDataHoldMsFor(models, env.REQUEST_TIMEOUT_MS);
  /** Set when shutdown starts: the telemetry flush gets whatever is left of the deadline. */
  let shutdownStartedAt = 0;
  const POOL_CLOSE_MARGIN_MS = cloud ? 1_000 : 2_000;

  let spendGuard: SpendGuard | undefined;
  if (cloud && env.ROUTY_DAILY_SPEND_CAP_USD !== undefined) {
    logger.info({ ignored: ["ROUTY_DAILY_SPEND_CAP_USD"] }, "cloud mode: ignoring the global spend cap; each environment has its own (environments.daily_spend_cap_usd)");
  } else if (env.ROUTY_DAILY_SPEND_CAP_USD !== undefined) {
    spendGuard = new SpendGuard(env.ROUTY_DAILY_SPEND_CAP_USD);
    if (db) {
      // Seed with today's recorded spend so a restart does not reset the cap.
      try {
        const midnight = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;
        const rows = await db.sql<{ usd: string | null }[]>`
          select sum(estimated_cost_usd)::text as usd from inference_requests where created_at >= ${midnight}::timestamptz`;
        spendGuard.seed(Number(rows[0]?.usd ?? 0));
      } catch (err) {
        logger.warn({ err }, "could not read today's spend for the daily cap; counting from zero");
      }
    }
    logger.info({ capUsd: env.ROUTY_DAILY_SPEND_CAP_USD, spentTodayUsd: spendGuard.spent }, "daily spend cap enabled");
  }
  if (env.ROUTY_PASSTHROUGH) {
    logger.warn("ROUTY_PASSTHROUGH is on: no routing, shadow, fallback or sessions; every request uses the model it names");
  }

  const usage = cloud ? new UsageCounter({ sql: db!.sql, logger, flushMs: env.CLOUD_USAGE_FLUSH_MS }) : null;
  usage?.start();

  const authenticator = cloud ? new CloudKeyAuthenticator({
    lookup: new PostgresKeyLookup(db!.sql),
    logger,
    appUrl: env.ROUTY_DASHBOARD_URL!,
    cacheMax: env.CLOUD_AUTH_CACHE_MAX,
    positiveTtlMs: env.CLOUD_AUTH_CACHE_TTL_MS,
    negativeTtlMs: env.CLOUD_AUTH_NEGATIVE_TTL_MS,
  }) : null;
  const tenants = cloud ? new TenantRuntime({
    source: new PostgresCredentialSource(db!.sql),
    catalogue: catalogue!,
    keys: env.credentialKeys,
    logger,
    appUrl: env.ROUTY_DASHBOARD_URL!,
    timeoutMs: env.REQUEST_TIMEOUT_MS,
    queueTimeoutMs: env.PROVIDER_QUEUE_TIMEOUT_MS,
    allowPrivateUpstreams: env.ROUTY_ALLOW_PRIVATE_UPSTREAMS,
    credentialsTtlMs: env.CLOUD_CONFIG_CACHE_TTL_MS,
    providerCacheMax: env.CLOUD_PROVIDER_CACHE_MAX,
  }) : null;
  // Dashboard changes (revoked keys, new credentials, modes, plans) reach the caches at once.
  const controlListener = cloud ? new ControlListener({ url: env.DATABASE_URL!, notifier: db!.sql, caches: new ControlCaches(authenticator!, tenants!, logger), logger }) : null;

  const { app, abortInFlight } = await buildApp({
    logger,
    // Cloud mode has no static key (tenants use their own): an unguessable, unused placeholder.
    routyApiKey: cloud ? randomBytes(32).toString("hex") : env.ROUTY_API_KEY!,
    ...(cloud
      ? {
          cloud: true,
          usage: usage!,
          internalApi: { token: env.ROUTY_INTERNAL_TOKEN!, analytics: new CloudAnalyticsService(analyticsDb!) },
          projectStats: (projectId: string) => new PostgresRoutingStats(analyticsDb!, logger, { ...routing.stats, projectId, onDemand: true }),
          cloudProxyTimeoutMs: env.REQUEST_TIMEOUT_MS,
          cloudDatabaseCheck: () => db!.ping(2_000),
          authenticator: authenticator!,
          tenants: tenants!,
        }
      : {}),
    providers,
    models,
    telemetrySink: sink,
    maxRetries: env.MAX_RETRIES,
    retryBaseDelayMs: env.RETRY_BASE_DELAY_MS,
    logRequestContent: env.LOG_REQUEST_CONTENT,
    firstDataHoldMs,
    clientStallMs: env.REQUEST_TIMEOUT_MS,
    telemetryMaxPending: env.TELEMETRY_MAX_PENDING,
    // Whatever is left of the shutdown deadline when the flush starts, minus a margin for closing the pools.
    shutdownFlushMs: () => env.SHUTDOWN_TIMEOUT_MS - (Date.now() - shutdownStartedAt) - POOL_CLOSE_MARGIN_MS,
    routing,
    qualityScores,
    predictor,
    routingTelemetrySink: routingSink,
    ...(routingStats ? { routingStats } : {}),
    ...(!cloud && env.ROUTY_ADMIN_API_KEY ? { adminApiKey: env.ROUTY_ADMIN_API_KEY } : {}),
    analytics,
    ...(sessionStore ? { sessionStore } : {}),
    sessionAnalytics,
    ...(spendGuard ? { spendGuard } : {}),
    passthrough: env.ROUTY_PASSTHROUGH,
    ...(qualityCheckSink ? { qualityCheckSink } : {}),
    ...(env.QUALITY_SEED_REPLAY_PATH ? { qualitySeedReplayPath: env.QUALITY_SEED_REPLAY_PATH } : {}),
  });

  /**
   * Graceful shutdown with a deadline: stop accepting requests, give in-flight ones
   * SHUTDOWN_DRAIN_MS to finish, then end them (streams get an in-band error event), flush
   * telemetry and session writes (bounded), close the pools. A hard timer exits by
   * SHUTDOWN_TIMEOUT_MS whatever happens, before Docker's SIGKILL.
   */
  const flushLogs = () => new Promise<void>((resolve) => logger.flush(() => resolve()));
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      logger.warn({ signal }, "already shutting down");
      return;
    }
    shuttingDown = true;
    shutdownStartedAt = Date.now();
    logger.info({ signal, drainMs: env.SHUTDOWN_DRAIN_MS, timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, "shutting down");
    const hard = setTimeout(() => {
      logger.error({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, "shutdown deadline exceeded: exiting");
      logger.flush();
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    hard.unref();
    let code = 0;
    // Written now and again on close: whatever happens during the drain, these counts are safe.
    void usage?.flush();
    // app.close() first: the server stops accepting requests (new ones get 503) before the
    // drain timer can end anything, whatever the retention job is doing.
    const closing = app.close();
    const drain = setTimeout(() => {
      logger.warn("shutdown: ending in-flight requests");
      abortInFlight();
    }, env.SHUTDOWN_DRAIN_MS);
    drain.unref();
    const results = await Promise.allSettled([retention?.stop(), closing]);
    for (const r of results) {
      if (r.status === "rejected") {
        logger.error({ err: r.reason }, "error while closing the server");
        code = 1;
      }
    }
    clearTimeout(drain);
    await Promise.allSettled([db?.close(), analyticsDb?.close(), controlListener?.stop()]);
    await flushLogs();
    process.exit(code);
  };
  // `on`, not `once`: a second Ctrl-C must not fall through to Node's default handler and
  // kill the process mid-drain.
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  controlListener?.start();
  await app.listen({ host: env.HOST, port: env.PORT });
  retention?.start();
  logger.info(
    { providers: providers.ids(), telemetry: sink.name, timeoutMs: env.REQUEST_TIMEOUT_MS, maxRetries: env.MAX_RETRIES },
    `Routy listening on http://${env.HOST}:${env.PORT}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
