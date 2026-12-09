import { buildApp } from "./app.js";
import { ConfigError, loadEnv } from "./config/env.js";
import { loadModelsFile } from "./config/models.js";
import { createProviderRegistryFromEnv } from "./core/providers/provider-registry.js";
import { createDatabase, type DatabaseHandle } from "./database/client.js";
import { createLogger } from "./observability/logger.js";
import { LogTelemetrySink, PostgresTelemetrySink, type TelemetrySink } from "./observability/telemetry.service.js";
import { RoutingAnalyticsService } from "./analytics/routing-analytics.service.js";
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
import { TelemetryRetention } from "./observability/telemetry-retention.js";

async function main() {
  let env;
  let models;
  let routing;
  let qualityScores;
  try {
    env = loadEnv();
    models = loadModelsFile(env.MODELS_CONFIG_PATH);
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
  const providers = createProviderRegistryFromEnv(env);
  if (providers.ids().length === 0) {
    logger.warn("no providers configured: set NVIDIA_NIM_API_KEY and/or OPENAI_API_KEY");
  }

  let db: DatabaseHandle | null = null;
  let retention: TelemetryRetention | null = null;
  let analyticsDb: DatabaseHandle | null = null;
  let sink: TelemetrySink;
  let routingSink: RoutingTelemetrySink;
  let routingStats: RoutingStatsSource | undefined;
  let analytics: RoutingAnalyticsService | null = null;
  let sessionStore: SessionStore | undefined;
  let sessionAnalytics: SessionAnalyticsService | null = null;
  if (env.TELEMETRY_SINK === "postgres") {
    db = createDatabase(env.DATABASE_URL!, {
      max: env.DATABASE_POOL_MAX,
      statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
      applicationName: "routy",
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
    });
    // Batched telemetry writes; at most TELEMETRY_MAX_PENDING rows wait in memory.
    const batch = { maxBuffered: env.TELEMETRY_MAX_PENDING };
    sink = new PostgresTelemetrySink(db, { logger, batch });
    routingSink = new PostgresRoutingTelemetrySink(db, { logger, batch });
    routingStats = new PostgresRoutingStats(analyticsDb, logger, { windowHours: routing.stats.windowHours, refreshMs: routing.stats.refreshMs });
    analytics = new RoutingAnalyticsService(analyticsDb);
    sessionStore = new PostgresSessionStore(db);
    sessionAnalytics = new SessionAnalyticsService(analyticsDb);
    retention = new TelemetryRetention(db, logger, { retentionDays: env.TELEMETRY_RETENTION_DAYS });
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

  const { app, abortInFlight } = await buildApp({
    logger,
    routyApiKey: env.ROUTY_API_KEY,
    providers,
    models,
    telemetrySink: sink,
    maxRetries: env.MAX_RETRIES,
    retryBaseDelayMs: env.RETRY_BASE_DELAY_MS,
    logRequestContent: env.LOG_REQUEST_CONTENT,
    firstDataHoldMs: env.REQUEST_TIMEOUT_MS * 2,
    telemetryMaxPending: env.TELEMETRY_MAX_PENDING,
    // Whatever is left of the shutdown deadline after the drain, minus a margin for closing the pools.
    shutdownFlushMs: Math.max(1_000, env.SHUTDOWN_TIMEOUT_MS - env.SHUTDOWN_DRAIN_MS - 2_000),
    routing,
    qualityScores,
    predictor,
    routingTelemetrySink: routingSink,
    ...(routingStats ? { routingStats } : {}),
    ...(env.ROUTY_ADMIN_API_KEY ? { adminApiKey: env.ROUTY_ADMIN_API_KEY } : {}),
    analytics,
    ...(sessionStore ? { sessionStore } : {}),
    sessionAnalytics,
  });

  /**
   * Graceful shutdown with a deadline: stop accepting requests, give in-flight ones
   * SHUTDOWN_DRAIN_MS to finish, then end them (streams get an in-band error event), flush
   * telemetry and session writes (bounded), close the pools. A hard timer exits by
   * SHUTDOWN_TIMEOUT_MS whatever happens, before Docker's SIGKILL.
   */
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, drainMs: env.SHUTDOWN_DRAIN_MS, timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, "shutting down");
    const hard = setTimeout(() => {
      logger.error({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, "shutdown deadline exceeded: exiting");
      logger.flush();
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    hard.unref();
    const drain = setTimeout(() => {
      logger.warn("shutdown: ending in-flight requests");
      abortInFlight();
    }, env.SHUTDOWN_DRAIN_MS);
    drain.unref();
    let code = 0;
    try {
      await retention?.stop();
      await app.close();
    } catch (err) {
      logger.error({ err }, "error while closing the server");
      code = 1;
    }
    clearTimeout(drain);
    await Promise.allSettled([db?.close(), analyticsDb?.close()]);
    logger.flush();
    process.exit(code);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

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
