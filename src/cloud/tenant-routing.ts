import { ModelRegistry } from "../core/models/model-registry.js";
import type { ModelConfig } from "../core/models/model.types.js";
import { keyedHealthView, type ProviderHealthTracker } from "../core/providers/health-tracker.js";
import type { RoutingPredictor } from "../core/routing/prediction/prediction.types.js";
import { QualityStore, type QualityScoresFile } from "../core/routing/quality/quality-store.js";
import type { RoutingConfig } from "../core/routing/routing.config.js";
import { RoutingEngine } from "../core/routing/routing.engine.js";
import { RoutingService } from "../core/routing/routing.service.js";
import type { SessionManager } from "../core/sessions/session-manager.js";
import type { Logger } from "../observability/logger.js";
import type { RoutingTelemetryService } from "../observability/routing-telemetry.service.js";
import type { Catalogue } from "./catalogue.js";
import type { ProjectStats } from "./project-stats.js";
import { modelHealthKey, type TenantContext, type TenantCredential } from "./tenant-runtime.js";

export interface TenantRoutingOptions {
  /** config/routing.cloud.json. Its `models` map is replaced by the catalogue's routing fields. */
  config: RoutingConfig;
  catalogue: Catalogue;
  /** Shared trackers, read through keys that contain the credential id. */
  health: ProviderHealthTracker;
  modelHealth: ProviderHealthTracker;
  stats: ProjectStats;
  qualityScores: QualityScoresFile | null;
  predictor: RoutingPredictor;
  telemetry: RoutingTelemetryService;
  /** Shared: its keys are namespaced per environment. */
  sessions: SessionManager;
  logger: Logger;
}

/**
 * The routing engine as one tenant sees it (GW-4): the candidates are the routable catalogue
 * models its own active credentials serve, health is its credentials', and the statistics are
 * its project's. Everything comes from the request's TenantContext; there is no "current
 * tenant". Services are small and stateless, so one is built per credential list and dropped
 * with it (the list is replaced when its cache entry expires or is evicted).
 */
export class TenantRouting {
  readonly config: RoutingConfig;
  readonly #quality: QualityStore;
  readonly #services = new WeakMap<readonly TenantCredential[], RoutingService>();

  constructor(private readonly opts: TenantRoutingOptions) {
    const models: RoutingConfig["models"] = {};
    for (const e of opts.catalogue.enabled()) {
      const { tier, relativeCost, fallbackLatencyMs } = e.routing;
      models[e.id] = { tier, ...(relativeCost !== undefined ? { relativeCost } : {}), ...(fallbackLatencyMs !== undefined ? { fallbackLatencyMs } : {}) };
    }
    const { safeDefaultModel: _unused, ...config } = opts.config;
    this.config = { ...config, models };
    this.#quality = new QualityStore(opts.qualityScores, this.config.quality, this.config.models);
    // A catalogue entry the registry would refuse must stop the gateway at startup, not fail a request.
    new ModelRegistry(opts.catalogue.enabled().map((e) => opts.catalogue.toModelConfig(e, e.provider)), () => true);
  }

  /** The tenant's candidates: routable catalogue models whose provider it has a key for. */
  candidates(credentials: readonly TenantCredential[]): ModelConfig[] {
    const byProvider = new Map<string, TenantCredential>(credentials.map((c) => [c.provider, c]));
    return this.opts.catalogue
      .enabled()
      .filter((e) => e.routing.routable && byProvider.has(e.provider))
      .map((e) => this.opts.catalogue.toModelConfig(e, byProvider.get(e.provider)!.slug));
  }

  serviceFor(ctx: TenantContext): RoutingService {
    let service = this.#services.get(ctx.credentials);
    if (!service) this.#services.set(ctx.credentials, (service = this.#build(ctx)));
    return service;
  }

  #build(ctx: TenantContext): RoutingService {
    const { health, modelHealth, predictor, telemetry, sessions, logger } = this.opts;
    const bySlug = new Map(ctx.credentials.map((c) => [c.slug, c]));
    const models = this.candidates(ctx.credentials);
    // Every catalogue model the tenant can call, not only candidates: a named model is evaluated too.
    const byProvider = new Map<string, TenantCredential>(ctx.credentials.map((c) => [c.provider, c]));
    const modelKeys = new Map(
      this.opts.catalogue.enabled().flatMap((e) => {
        const c = byProvider.get(e.provider);
        return c ? [[e.id, modelHealthKey(c.id, e.providerModelId)] as const] : [];
      }),
    );
    // A key the provider just rejected, or one that can't be decrypted, isn't picked.
    const isUsable = (slug: string) => {
      const c = bySlug.get(slug);
      return c !== undefined && ctx.isUsable(c);
    };
    const registry = new ModelRegistry(models, isUsable);
    const stats = this.opts.stats.for(ctx.principal.projectId);
    const engine = new RoutingEngine({
      config: this.config,
      models: registry,
      providerHealth: keyedHealthView(health, (slug) => bySlug.get(slug)?.id ?? slug),
      modelHealth: keyedHealthView(modelHealth, (id) => modelKeys.get(id) ?? id),
      stats,
      quality: this.#quality,
      predictor,
      isProviderAvailable: isUsable,
    });
    return new RoutingService({ engine, models: registry, telemetry, stats, logger, sessions });
  }
}
