import { buildApp } from "./app.js";
import { ConfigError, loadEnv } from "./config/env.js";
import { loadModelsFile } from "./config/models.js";
import { createProviderRegistryFromEnv } from "./core/providers/provider-registry.js";
import { createDatabase, type DatabaseHandle } from "./database/client.js";
import { createLogger } from "./observability/logger.js";
import { LogTelemetrySink, PostgresTelemetrySink, type TelemetrySink } from "./observability/telemetry.service.js";

async function main() {
  let env;
  let models;
  try {
    env = loadEnv();
    models = loadModelsFile(env.MODELS_CONFIG_PATH);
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
  let sink: TelemetrySink;
  if (env.TELEMETRY_SINK === "postgres") {
    db = createDatabase(env.DATABASE_URL!);
    if (!(await db.ping())) {
      logger.fatal("cannot connect to PostgreSQL at DATABASE_URL (is it running? did you run `pnpm db:migrate`?)");
      await db.close();
      process.exit(1);
    }
    sink = new PostgresTelemetrySink(db);
  } else {
    logger.warn("TELEMETRY_SINK=log: telemetry is written to logs only, not persisted");
    sink = new LogTelemetrySink(logger);
  }

  const { app } = await buildApp({
    logger,
    routyApiKey: env.ROUTY_API_KEY,
    providers,
    models,
    telemetrySink: sink,
    maxRetries: env.MAX_RETRIES,
    retryBaseDelayMs: env.RETRY_BASE_DELAY_MS,
    logRequestContent: env.LOG_REQUEST_CONTENT,
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    await app.close();
    await db?.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ host: env.HOST, port: env.PORT });
  logger.info(
    { providers: providers.ids(), telemetry: sink.name, timeoutMs: env.REQUEST_TIMEOUT_MS, maxRetries: env.MAX_RETRIES },
    `Routy listening on http://${env.HOST}:${env.PORT}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
