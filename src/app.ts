import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { createAuthHook, StaticKeyAuthenticator, type Authenticator } from "./api/middleware/authentication.js";
import { registerErrorHandling } from "./api/middleware/error-handler.js";
import { genRequestId, REQUEST_ID_HEADER } from "./api/middleware/request-id.js";
import { registerChatCompletionsRoute } from "./api/routes/chat-completions.js";
import { registerHealthRoutes } from "./api/routes/health.js";
import { registerModelsRoutes } from "./api/routes/models.js";
import { InferenceService } from "./core/inference/inference.service.js";
import { ModelRegistry } from "./core/models/model-registry.js";
import type { ModelConfigInput } from "./core/models/model.types.js";
import { ProviderHealthTracker } from "./core/providers/health-tracker.js";
import type { ProviderRegistry } from "./core/providers/provider-registry.js";
import type { Logger } from "./observability/logger.js";
import { TelemetryService, type TelemetrySink } from "./observability/telemetry.service.js";

export const ROUTY_VERSION = "0.1.0";

export interface AppOptions {
  logger: Logger;
  routyApiKey: string;
  /** Overrides the static-key authenticator (e.g. a future DB-backed one). */
  authenticator?: Authenticator;
  providers: ProviderRegistry;
  models: ModelConfigInput[];
  telemetrySink: TelemetrySink;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  logRequestContent?: boolean;
  /** Max request body in bytes; coding agents send large contexts. */
  bodyLimit?: number;
}

export interface RoutyApp {
  app: FastifyInstance;
  telemetry: TelemetryService;
  health: ProviderHealthTracker;
  models: ModelRegistry;
}

export async function buildApp(opts: AppOptions): Promise<RoutyApp> {
  const startedAt = Date.now();
  const app = Fastify({
    // pino.Logger and FastifyBaseLogger differ only in optional typing details.
    loggerInstance: opts.logger as unknown as FastifyBaseLogger,
    genReqId: genRequestId,
    bodyLimit: opts.bodyLimit ?? 20 * 1024 * 1024,
  });

  const health = new ProviderHealthTracker();
  for (const id of opts.providers.ids()) health.register(id);
  const models = new ModelRegistry(opts.models, (providerId) => opts.providers.has(providerId));
  const telemetry = new TelemetryService(opts.telemetrySink, opts.logger);
  const inference = new InferenceService({
    models,
    providers: opts.providers,
    health,
    logger: opts.logger,
    maxRetries: opts.maxRetries ?? 0,
    retryBaseDelayMs: opts.retryBaseDelayMs ?? 250,
  });
  const authenticate = createAuthHook(opts.authenticator ?? new StaticKeyAuthenticator(opts.routyApiKey));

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
  });

  await app.register(async (v1) => {
    v1.addHook("preHandler", authenticate);
    registerModelsRoutes(v1, { models, startedAt });
    registerChatCompletionsRoute(v1, {
      inference,
      telemetry,
      logRequestContent: opts.logRequestContent ?? false,
    });
  });

  app.addHook("onClose", async () => {
    await telemetry.flush();
  });

  return { app, telemetry, health, models };
}
