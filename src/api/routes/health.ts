import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import type { ModelRegistry } from "../../core/models/model-registry.js";
import type { ProviderHealthTracker } from "../../core/providers/health-tracker.js";
import type { ProviderRegistry } from "../../core/providers/provider-registry.js";
import type { TelemetryService } from "../../observability/telemetry.service.js";

export interface HealthRouteDeps {
  providers: ProviderRegistry;
  health: ProviderHealthTracker;
  models: ModelRegistry;
  telemetry: TelemetryService;
  startedAt: number;
  version: string;
  authenticate: preHandlerAsyncHookHandler;
  /** Register GET /health/providers (global provider probes). Off in cloud mode, where it is a 404. */
  providerHealthRoute?: boolean;
  /**
   * Routy Cloud (C11.2): GET /health returns only {"status":"ok"}, or 503 when this database
   * check (select 1, bounded at 2 s) fails, so an uptime check catches a paused or down database.
   */
  cloudDatabaseCheck?: () => Promise<boolean>;
}

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  if (deps.cloudDatabaseCheck) {
    const check = deps.cloudDatabaseCheck;
    app.get("/health", async (_request, reply) => {
      void reply.header("cache-control", "no-store");
      if (await check().catch(() => false)) return { status: "ok" };
      return reply.code(503).send({ status: "unavailable" });
    });
    return;
  }

  /**
   * Public, cheap liveness/readiness: never calls upstream providers and never
   * returns credentials. Provider state is derived passively from live traffic.
   */
  app.get("/health", async (_request, reply) => {
    const telemetryHealthy = await deps.telemetry.healthy();
    const providers = deps.providers.ids().map((id) => {
      const s = deps.health.get(id);
      return {
        id,
        status: s?.status ?? "unknown",
        consecutive_failures: s?.consecutiveFailures ?? 0,
        last_success_at: s?.lastSuccessAt ?? null,
        last_failure_at: s?.lastFailureAt ?? null,
        last_error: s?.lastErrorKind ?? null,
      };
    });
    const servable = deps.models.listServable().length;
    const degraded =
      telemetryHealthy === false || servable === 0 || providers.some((p) => p.status === "down" || p.status === "degraded");
    void reply.header("cache-control", "no-store");
    return {
      status: degraded ? "degraded" : "ok",
      version: deps.version,
      uptime_s: Math.round((Date.now() - deps.startedAt) / 1000),
      telemetry: { sink: deps.telemetry.sinkName, healthy: telemetryHealthy },
      providers,
      models: { servable },
    };
  });

  if (deps.providerHealthRoute === false) return;

  /** Authenticated active check: probes each provider's /models endpoint. */
  app.get("/health/providers", { preHandler: deps.authenticate }, async () => {
    const results = await Promise.all(
      deps.providers.all().map(async (p) => ({
        id: p.id,
        kind: p.kind,
        ...(p.healthCheck ? await p.healthCheck() : { status: "unknown", checkedAt: new Date().toISOString() }),
      })),
    );
    return { providers: results };
  });
}
