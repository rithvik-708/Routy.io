import type { FastifyInstance } from "fastify";
import type { ModelRegistry } from "../../core/models/model-registry.js";
import type { ProviderHealthTracker } from "../../core/providers/health-tracker.js";
import { estimateLatency } from "../../core/routing/latency/latency-estimator.js";
import type { QualityStore } from "../../core/routing/quality/quality-store.js";
import { NoEligibleModelError } from "../../core/routing/routing.engine.js";
import type { RoutingService } from "../../core/routing/routing.service.js";
import type { RoutingStatsSource } from "../../core/routing/stats/routing-stats.js";
import { toRoutyError } from "../../utils/errors.js";
import { newDecisionId } from "../../utils/ids.js";
import {
  parseChatCompletionRequest,
  toModelParameters,
  toNormalizedMessages,
  toToolChoice,
  toToolDefinitions,
} from "../schemas/chat-completion.schema.js";
import { toRoutingInput } from "./inference-route.js";

export interface RoutingRoutesDeps {
  routing: RoutingService;
  models: ModelRegistry;
  quality: QualityStore;
  stats: RoutingStatsSource;
  modelHealth: ProviderHealthTracker;
}

/** Public (authenticated) routing inspection: strategies and the routing view of models. No secrets, no upstream ids. */
export function registerRoutingInfoRoutes(app: FastifyInstance, deps: RoutingRoutesDeps): void {
  app.get("/v1/routing/strategies", async () => {
    const cfg = deps.routing.config;
    return {
      object: "list",
      enabled: cfg.enabled,
      auto_model_ids: cfg.autoModelIds,
      default_strategy: cfg.defaultStrategy,
      client_selectable: cfg.policy.allowClientStrategy ? cfg.policy.allowedStrategies : [],
      data: deps.routing.engine.listStrategies(),
    };
  });

  app.get("/v1/routing/models", async () => {
    const cfg = deps.routing.config;
    const snap = deps.stats.snapshot();
    return {
      object: "list",
      stats_source: snap.source,
      stats_generated_at: snap.generatedAt.toISOString(),
      data: deps.models.listAll().map((m) => {
        const tierPrior = deps.quality.tierPrior(m.id);
        const overall = deps.quality.estimate(m.id, "unknown");
        const s = snap.models.get(m.id);
        const lat = estimateLatency({ modelId: m.id, expectedOutputTokens: 500, stats: snap, minSamples: cfg.stats.minSamples, health: "healthy", cfg });
        return {
          id: m.id,
          provider_id: m.providerId,
          servable: deps.models.isServable(m),
          capabilities: m.capabilities,
          tier: cfg.models[m.id]?.tier ?? null,
          quality: {
            tier_prior: tierPrior ?? null,
            tier_note: "Provisional heuristic, not measured correctness.",
            overall: overall ? { score: overall.score, source: overall.source, samples: overall.sampleCount } : null,
            benchmark_dataset: deps.quality.datasetVersion,
            // Agent tool set behind each dataset's scores (absent for a dataset: write-only runs).
            benchmark_toolsets: deps.quality.toolsets,
          },
          pricing_status: m.pricing ? (m.pricing.verificationStatus ?? "unverified") : "unknown",
          latency: {
            estimate_ms_for_500_output_tokens: lat.expectedMs,
            source: lat.source,
            samples: s?.sampleCount ?? 0,
            p50_ms: s?.latencyP50Ms ?? null,
            p95_ms: s?.latencyP95Ms ?? null,
            ttft_p50_ms: s?.ttftP50Ms ?? null,
            // TTFT ~ intercept + per_input_token x prompt tokens, when fitted (used per request by routing).
            ttft_by_input: s?.ttftByInput
              ? { intercept_ms: s.ttftByInput.interceptMs, per_input_token_ms: s.ttftByInput.perInputTokenMs, samples: s.ttftByInput.sampleCount, min_input_tokens: s.ttftByInput.minInputTokens, max_input_tokens: s.ttftByInput.maxInputTokens }
              : null,
            success_rate: s?.successRate ?? null,
          },
          // Agent turns cut off at the token limit in the stats window (scales routing quality).
          truncation: {
            rate: s?.truncation?.rate ?? null,
            agent_turns: s?.truncation?.sampleCount ?? 0,
            cut_off: s?.truncation?.truncatedCount ?? 0,
            // Tool calls written as text (R-54): counted with cut-offs in the quality adjustment.
            tool_call_as_text: s?.truncation?.textToolCallCount ?? 0,
            applied_to_quality: cfg.quality.truncationAdjustment.enabled && (s?.truncation?.sampleCount ?? 0) >= cfg.stats.minSamples,
          },
          health: deps.modelHealth.get(m.id)?.status ?? "unknown",
        };
      }),
    };
  });
}

/**
 * Dry-run routing decision for a chat request body: no inference, nothing
 * persisted. The model field is ignored; the result is what model "auto" would pick.
 */
export function registerRoutingExplainRoute(app: FastifyInstance, deps: RoutingRoutesDeps): void {
  app.post("/v1/routing/explain", async (request, reply) => {
    const body = parseChatCompletionRequest(request.body);
    const cfg = deps.routing.config;
    const inferenceReq = {
      model: cfg.autoModelIds[0]!,
      messages: toNormalizedMessages(body),
      params: toModelParameters(body),
      ...(body.tools ? { tools: toToolDefinitions(body) } : {}),
      ...(body.tool_choice !== undefined ? { toolChoice: toToolChoice(body) } : {}),
      stream: body.stream === true,
    };
    const input = toRoutingInput(request.id, cfg.autoModelIds[0]!, body.routing, inferenceReq);
    const resolved = deps.routing.resolve(input);
    try {
      const decision = await deps.routing.engine.decide(deps.routing.toRoutingRequest(input, resolved), {
        mode: "intelligent",
        strategy: resolved.strategy,
        decisionId: newDecisionId(),
      });
      return { object: "routing.decision", dry_run: true, decision };
    } catch (err) {
      if (err instanceof NoEligibleModelError) {
        const e = deps.routing.refusalError(err);
        return reply.code(e.status).send({
          object: "routing.decision",
          dry_run: true,
          error: { code: e.code, message: e.message },
          candidates: err.evaluations,
          classification: err.analyzed.analysis.classification,
          complexity: err.analyzed.analysis.complexity,
        });
      }
      throw toRoutyError(err);
    }
  });
}
