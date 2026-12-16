import type { FastifyInstance } from "fastify";
import type { QualityChecker } from "../../core/routing/quality/quality-checker.js";
import type { QualityStore } from "../../core/routing/quality/quality-store.js";
import type { RoutingConfig } from "../../core/routing/routing.config.js";

/** GET /v1/routing/quality (admin): live pass rate per model x category (#139). */
export function registerQualityRoute(app: FastifyInstance, deps: { quality: QualityStore; checker: QualityChecker | null; config: RoutingConfig["quality"]["live"] }): void {
  app.get("/v1/routing/quality", async () => ({
    object: "list",
    live_enabled: deps.config.enabled,
    baseline_model: deps.config.baselineModel ?? null,
    judge_model: deps.config.judgeModel ?? null,
    sample_rate: deps.config.sampleRate,
    pass_score: deps.config.passScore,
    min_samples: deps.config.minSamples,
    dropped_checks: deps.checker?.dropped ?? 0,
    data: deps.quality
      .liveCounts()
      .sort((a, b) => a.modelId.localeCompare(b.modelId) || a.category.localeCompare(b.category))
      .map((c) => ({
        model: c.modelId,
        category: c.category,
        passed: c.passed,
        checks: c.total,
        pass_rate: c.total > 0 ? Math.round((c.passed / c.total) * 1000) / 1000 : null,
        // Routing uses it once there are min_samples checks.
        used_by_routing: deps.config.enabled && c.total >= deps.config.minSamples,
      })),
  }));
}
