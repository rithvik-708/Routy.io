import type { Logger } from "../../observability/logger.js";
import type { RoutingTelemetryRecord, RoutingTelemetryService } from "../../observability/routing-telemetry.service.js";
import type { RequestTelemetry } from "../../observability/telemetry.service.js";
import { invalidRoutingControl, noEligibleModel, type RoutyError } from "../../utils/errors.js";
import { newDecisionId } from "../../utils/ids.js";
import type { InferenceTracker } from "../inference/inference.tracker.js";
import type { ChatMessage, ToolChoice, ToolDefinition } from "../inference/inference.types.js";
import { missingCapabilities, requiredCapabilities } from "../models/capabilities.js";
import type { ModelRegistry } from "../models/model-registry.js";
import type { ModelConfig } from "../models/model.types.js";
import { clipReasons } from "./decision/decision-builder.js";
import type { FallbackStep } from "./reliability/routing-fallback.js";
import { NoEligibleModelError, type RoutingEngine } from "./routing.engine.js";
import type { CandidateEvaluation, ClientRoutingControls, RoutingConstraints, RoutingDecision, RoutingMode, RoutingRequest, TaskCategory } from "./routing.types.js";
import { PROVIDER_FAILURE_CODES, type RoutingStatsSource } from "./stats/routing-stats.js";

/** Protocol-independent input for routing, built by the API layer from a validated request. */
export interface RoutingInput {
  requestId: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[] | undefined;
  toolChoice?: ToolChoice | undefined;
  responseFormat?: "text" | "json_object" | "json_schema" | undefined;
  maxTokens?: number | undefined;
  stream: boolean;
  controls?: ClientRoutingControls | undefined;
}

export interface ResolvedRouting {
  mode: RoutingMode;
  strategy: string;
  constraints: RoutingConstraints;
  /** Assigned up front so the inference row can reference it; null in fixed mode. */
  decisionId: string | null;
}

export interface IntelligentPlan {
  decision: RoutingDecision | null;
  /** Servable models in preference order: [0] is executed, the rest are fallbacks. */
  models: ModelConfig[];
  /** Set when the engine failed and a safe default was used instead. */
  routingError: string | null;
}

export interface RoutingServiceDeps {
  engine: RoutingEngine;
  models: ModelRegistry;
  telemetry: RoutingTelemetryService;
  stats: RoutingStatsSource;
  logger: Logger;
}

/** Deterministic sampling in [0,1) from the request id (FNV-1a). */
export function sampleFraction(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0x1_0000_0000;
}

const HEALTH_ONLY_REASONS = new Set(["model_down", "provider_not_configured", "model_disabled"]);

/**
 * Routing orchestration for the gateway: resolves the routing mode under the
 * administrator policy, asks the engine for a decision, falls back to a safe
 * default when the ENGINE fails (a routing failure, distinct from an inference
 * failure), runs shadow evaluations off the request path, and records routing
 * telemetry together with the request's actual outcome.
 */
export class RoutingService {
  constructor(private readonly deps: RoutingServiceDeps) {}

  get config() {
    return this.deps.engine.config;
  }

  get engine() {
    return this.deps.engine;
  }

  isAutoModel(model: string): boolean {
    return this.config.enabled && this.config.autoModelIds.includes(model);
  }

  /** Decide the mode, strategy and effective constraints. Throws 400 for invalid or disallowed controls. */
  resolve(input: RoutingInput): ResolvedRouting {
    const cfg = this.config;
    const c = input.controls;
    const auto = this.isAutoModel(input.model);
    const hasConstraints =
      c !== undefined &&
      (c.maxCostUsd !== undefined ||
        c.maxLatencyMs !== undefined ||
        c.minQualityScore !== undefined ||
        c.preferredProviders !== undefined ||
        c.excludedProviders !== undefined ||
        c.excludedModels !== undefined);

    let mode: RoutingMode;
    if (auto) {
      if (c?.mode && c.mode !== "intelligent") {
        throw invalidRoutingControl(`Model '${input.model}' always uses intelligent routing; routing.mode '${c.mode}' cannot be combined with it.`, "routing.mode");
      }
      mode = "intelligent";
    } else {
      if (c?.mode === "intelligent") {
        throw invalidRoutingControl(`To let Routy choose the model, send model '${cfg.autoModelIds[0]}'. An explicit model is never rerouted.`, "routing.mode");
      }
      if (c?.mode === "shadow") {
        if (!cfg.enabled) throw invalidRoutingControl("Routing is disabled on this gateway.", "routing.mode");
        if (!cfg.policy.allowClientShadow) throw invalidRoutingControl("Clients may not request shadow routing on this gateway.", "routing.mode");
        mode = "shadow";
      } else if (cfg.enabled && cfg.explicitModelMode === "shadow" && c?.mode !== "fixed") {
        mode = sampleFraction(input.requestId) < cfg.shadowSampleRate ? "shadow" : "fixed";
      } else {
        mode = "fixed";
      }
      const routingCanApply = c?.mode === "shadow" || (cfg.enabled && cfg.explicitModelMode === "shadow" && c?.mode !== "fixed");
      if ((hasConstraints || c?.strategy) && !routingCanApply) {
        throw invalidRoutingControl(
          `Routing strategy and constraints apply only to model '${cfg.autoModelIds[0]}' (or routing.mode 'shadow'); '${input.model}' is used as requested.`,
        );
      }
    }

    let strategy: string = cfg.defaultStrategy;
    if (c?.strategy) {
      if (!cfg.policy.allowClientStrategy) throw invalidRoutingControl("Clients may not choose the routing strategy on this gateway.", "routing.strategy");
      if (!cfg.policy.allowedStrategies.includes(c.strategy)) {
        throw invalidRoutingControl(`Routing strategy '${c.strategy}' is not allowed. Allowed: ${cfg.policy.allowedStrategies.join(", ")}.`, "routing.strategy");
      }
      strategy = c.strategy;
    }
    if (!this.deps.engine.hasStrategy(strategy)) {
      throw invalidRoutingControl(`Routing strategy '${strategy}' is not available on this gateway.`, "routing.strategy");
    }
    if (hasConstraints && !cfg.policy.allowClientConstraints) {
      throw invalidRoutingControl("Clients may not set routing constraints on this gateway.");
    }
    return { mode, strategy, constraints: this.effectiveConstraints(c), decisionId: mode === "fixed" ? null : newDecisionId() };
  }

  /** Client constraints intersected with administrator limits: clients can tighten, never loosen. */
  effectiveConstraints(c: ClientRoutingControls | undefined): RoutingConstraints {
    const hard = this.config.policy.hardLimits;
    const min = (a?: number, b?: number) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));
    const max = (a?: number, b?: number) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));
    const out: RoutingConstraints = {};
    const cost = min(c?.maxCostUsd, hard.maxEstimatedCostUsd);
    const latency = min(c?.maxLatencyMs, hard.maxLatencyMs);
    const quality = max(c?.minQualityScore, hard.minQualityScore);
    if (cost !== undefined) out.maxEstimatedCostUsd = cost;
    if (latency !== undefined) out.maxLatencyMs = latency;
    if (quality !== undefined) out.minQualityScore = quality;
    const exProviders = [...new Set([...hard.excludedProviderIds, ...(c?.excludedProviders ?? [])])];
    const exModels = [...new Set([...hard.excludedModelIds, ...(c?.excludedModels ?? [])])];
    if (exProviders.length) out.excludedProviderIds = exProviders;
    if (exModels.length) out.excludedModelIds = exModels;
    if (c?.preferredProviders?.length) out.preferredProviderIds = c.preferredProviders.filter((p) => !exProviders.includes(p));
    return out;
  }

  toRoutingRequest(input: RoutingInput, resolved: ResolvedRouting): RoutingRequest {
    return {
      requestId: input.requestId,
      messages: input.messages,
      requestedModel: input.model,
      stream: input.stream,
      ...(input.tools ? { tools: input.tools } : {}),
      ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
      ...(input.responseFormat ? { responseFormat: input.responseFormat } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      constraints: resolved.constraints,
    };
  }

  /**
   * Intelligent mode. Routing failures (engine error, timeout) fall back to the safe
   * default model and are recorded; "no eligible model" is a client-visible error.
   */
  async planIntelligent(input: RoutingInput, resolved: ResolvedRouting): Promise<IntelligentPlan> {
    const decisionId = resolved.decisionId!;
    const maxModels = 1 + (this.config.fallback.enabled ? this.config.fallback.maxAttempts : 0);
    try {
      const decision = await this.deps.engine.decide(this.toRoutingRequest(input, resolved), { mode: "intelligent", strategy: resolved.strategy, decisionId });
      const models = decision.ranking.flatMap((id) => {
        const m = this.deps.models.find(id);
        return m ? [m] : [];
      });
      return { decision, models: models.slice(0, maxModels), routingError: null };
    } catch (err) {
      if (err instanceof NoEligibleModelError) {
        const routyErr = this.noEligibleError(err.evaluations);
        this.recordNotExecuted(input, resolved, err, routyErr);
        throw routyErr;
      }
      const safe = this.safeFallbackModels(input, resolved.constraints);
      this.deps.logger.warn({ err, requestId: input.requestId, decisionId }, "routing engine failed; using safe default model");
      if (safe.length === 0) {
        const routyErr = noEligibleModel("the routing engine failed and no safe default model can serve this request.", true);
        throw routyErr;
      }
      return { decision: null, models: safe.slice(0, maxModels), routingError: `${(err as Error).name}: ${(err as Error).message}`.slice(0, 300) };
    }
  }

  /** Record the routing row when the request finishes (actual usage, cost, fallback). */
  attachIntelligent(tracker: InferenceTracker, input: RoutingInput, resolved: ResolvedRouting, plan: IntelligentPlan, chain: () => FallbackStep[]): void {
    tracker.onFinish((t) => {
      this.observe(t, plan.decision?.taskCategory);
      const steps = chain();
      // Failed attempts recovered by fallback have no telemetry row of their own.
      for (const s of steps) {
        this.deps.stats.observe({
          modelId: s.fromModel,
          success: false,
          providerFailure: true,
          latencyMs: 0,
          ttftMs: null,
          generationMs: null,
          outputTokens: null,
          timestamp: Date.now(),
        });
      }
      this.deps.telemetry.track(
        Promise.resolve(
          this.buildRecord({
            input,
            resolved,
            decision: plan.decision,
            executedModel: t.resolvedModel,
            routingError: plan.routingError,
            fallbackChain: steps,
            outcome: t,
          }),
        ),
      );
    });
  }

  /**
   * Shadow mode: evaluate routing off the request path (after dispatch), never
   * executing anything. Failures are recorded and never affect the request.
   */
  attachShadow(tracker: InferenceTracker, input: RoutingInput, resolved: ResolvedRouting, actualModelId: string): void {
    const decisionP = new Promise<RoutingDecision | Error>((resolve) => {
      setImmediate(() => {
        try {
          this.deps.engine
            .decide(this.toRoutingRequest(input, resolved), { mode: "shadow", strategy: resolved.strategy, decisionId: resolved.decisionId! })
            .then(resolve, (err: unknown) => resolve(err instanceof Error ? err : new Error(String(err))));
        } catch (err) {
          resolve(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
    tracker.onFinish((t) => {
      this.deps.telemetry.track(
        decisionP.then((d) => {
          const decision = d instanceof Error ? null : d;
          this.observe(t, decision?.taskCategory ?? (d instanceof NoEligibleModelError ? d.analyzed.analysis.classification.primaryCategory : undefined));
          return this.buildRecord({
            input,
            resolved,
            decision,
            executedModel: actualModelId,
            routingError: d instanceof Error ? (d instanceof NoEligibleModelError ? "no_eligible_model" : `${d.name}: ${d.message}`.slice(0, 300)) : null,
            fallbackChain: [],
            outcome: t,
            noEligible: d instanceof NoEligibleModelError ? d : undefined,
          });
        }),
      );
    });
  }

  /** Fixed mode with no shadow evaluation: only feed latency/reliability stats. */
  attachFixed(tracker: InferenceTracker): void {
    tracker.onFinish((t) => this.observe(t, undefined));
  }

  private observe(t: RequestTelemetry, category: TaskCategory | undefined): void {
    if (!t.resolvedModel || t.clientDisconnected) return;
    this.deps.stats.observe({
      modelId: t.resolvedModel,
      ...(category ? { category } : {}),
      success: t.status === "success",
      providerFailure: t.errorCode !== null && PROVIDER_FAILURE_CODES.has(t.errorCode),
      latencyMs: t.latencyMs,
      ttftMs: t.timeToFirstTokenMs,
      generationMs: t.generationMs,
      outputTokens: t.usage.outputTokens,
      timestamp: Date.now(),
    });
  }

  private safeFallbackModels(input: RoutingInput, constraints: RoutingConstraints): ModelConfig[] {
    const reqs = requiredCapabilities({
      stream: input.stream,
      tools: input.tools,
      messages: input.messages,
      params: input.responseFormat ? { responseFormat: { type: input.responseFormat } as never } : {},
    });
    const safeId = this.config.safeDefaultModel;
    return this.deps.models
      .listServable()
      .filter(
        (m) =>
          missingCapabilities(m, reqs).length === 0 &&
          !constraints.excludedModelIds?.includes(m.id) &&
          !constraints.excludedProviderIds?.includes(m.providerId),
      )
      .sort((a, b) => (a.id === safeId ? -1 : b.id === safeId ? 1 : a.id < b.id ? -1 : 1));
  }

  noEligibleError(evaluations: CandidateEvaluation[]): RoutyError {
    const counts = new Map<string, number>();
    for (const ev of evaluations) for (const r of ev.rejectionReasons) counts.set(r, (counts.get(r) ?? 0) + 1);
    const explain = (r: string) =>
      r === "cost_unknown_under_cost_constraint" ? `${r} (pricing is unknown, so a cost limit cannot be verified)` : r;
    const detail = [...counts.entries()].map(([r, n]) => `${n}x ${explain(r)}`).join(", ") || "no models are configured";
    const onlyHealth = evaluations.length > 0 && evaluations.every((ev) => ev.rejectionReasons.every((r) => HEALTH_ONLY_REASONS.has(r)));
    return noEligibleModel(`${detail}.`, onlyHealth);
  }

  private recordNotExecuted(input: RoutingInput, resolved: ResolvedRouting, err: NoEligibleModelError, routyErr: RoutyError): void {
    this.deps.telemetry.track(
      Promise.resolve(
        this.buildRecord({
          input,
          resolved,
          decision: null,
          executedModel: null,
          routingError: "no_eligible_model",
          fallbackChain: [],
          outcome: null,
          noEligible: err,
          notExecuted: { httpStatus: routyErr.status, errorCode: routyErr.code },
        }),
      ),
    );
  }

  private buildRecord(o: {
    input: RoutingInput;
    resolved: ResolvedRouting;
    decision: RoutingDecision | null;
    executedModel: string | null;
    routingError: string | null;
    fallbackChain: FallbackStep[];
    outcome: RequestTelemetry | null;
    noEligible?: NoEligibleModelError | undefined;
    notExecuted?: { httpStatus: number; errorCode: string };
  }): RoutingTelemetryRecord {
    const d = o.decision;
    const analysis = o.noEligible?.analyzed.analysis;
    const cls = d?.classification ?? analysis?.classification;
    const cx = d?.complexityDetail ?? analysis?.complexity;
    const selectedPrediction = d?.prediction?.predictions.find((p) => p.modelId === d.selectedModel);

    let shadowAgreement: boolean | null = null;
    let costDelta: number | null = null;
    let latencyDelta: number | null = null;
    let qualityDelta: number | null = null;
    if (o.resolved.mode === "shadow" && d && o.executedModel) {
      shadowAgreement = d.selectedModel === o.executedModel;
      const sel = d.candidateModels.find((c) => c.modelId === d.selectedModel);
      const act = d.candidateModels.find((c) => c.modelId === o.executedModel);
      if (sel && act) {
        if (sel.estimatedCostUsd !== undefined && act.estimatedCostUsd !== undefined) costDelta = round10(sel.estimatedCostUsd - act.estimatedCostUsd);
        if (sel.estimatedLatencyMs !== undefined && act.estimatedLatencyMs !== undefined) latencyDelta = sel.estimatedLatencyMs - act.estimatedLatencyMs;
        if (sel.qualityScore !== undefined && act.qualityScore !== undefined) qualityDelta = round6(sel.qualityScore - act.qualityScore);
      }
    }
    const t = o.outcome;
    return {
      decisionId: o.resolved.decisionId!,
      requestId: o.input.requestId,
      mode: o.resolved.mode,
      strategy: d?.strategy ?? (o.routingError && o.resolved.mode === "intelligent" && !o.noEligible ? `${o.resolved.strategy} (failed: safe default)` : o.resolved.strategy),
      requestedModel: o.input.model,
      selectedModel: d?.selectedModel ?? (o.resolved.mode === "intelligent" && !o.noEligible ? (t?.resolvedModel ?? null) : null),
      selectedProvider: d?.selectedProvider ?? null,
      executedModel: o.executedModel,
      taskCategory: cls?.primaryCategory ?? null,
      secondaryCategories: cls?.secondaryCategories ?? [],
      classificationConfidence: cls?.confidence ?? null,
      complexity: cx?.level ?? null,
      complexityScore: cx?.score ?? null,
      confidence: d?.confidence ?? null,
      estimatedInputTokens: d?.estimatedInputTokens ?? analysis?.features.estimatedInputTokens.value ?? null,
      estimatedOutputTokens: d?.estimatedOutputTokens ?? null,
      estimatedCostUsd: d?.estimatedCostUsd ?? null,
      costKnown: d ? d.costKnown : null,
      estimatedLatencyMs: d?.estimatedLatencyMs ?? null,
      qualityScore: d?.qualityScore ?? null,
      qualitySource: d?.qualitySource ?? null,
      predictedCorrectness: selectedPrediction?.predictedCorrectness ?? null,
      predictedOutputTokens: selectedPrediction?.predictedOutputTokens ?? null,
      predictorVersion: d?.prediction?.modelVersion ?? null,
      features: d?.features ?? analysis?.features ?? null,
      candidates: d?.candidateModels ?? o.noEligible?.evaluations.slice(0, 64) ?? [],
      reasons: clipReasons([...(d?.reasons ?? []), ...(o.routingError ? [`routing error: ${o.routingError}`] : [])]),
      decisionLatencyMs: d?.decisionLatencyMs ?? o.noEligible?.decisionLatencyMs ?? null,
      fallbackOccurred: o.fallbackChain.length > 0 || (o.routingError !== null && o.resolved.mode === "intelligent" && !o.noEligible),
      fallbackChain: o.fallbackChain,
      routingError: o.routingError,
      shadowAgreement,
      shadowCostDeltaUsd: costDelta,
      shadowLatencyDeltaMs: latencyDelta,
      shadowQualityDelta: qualityDelta,
      inferenceStatus: t ? t.status : "not_executed",
      httpStatus: t?.httpStatus ?? o.notExecuted?.httpStatus ?? null,
      errorCode: t?.errorCode ?? o.notExecuted?.errorCode ?? null,
      inputTokens: t?.usage.inputTokens ?? null,
      outputTokens: t?.usage.outputTokens ?? null,
      actualCostUsd: t?.estimatedCostUsd ?? null,
      costStatus: t?.costStatus ?? null,
      latencyMs: t?.latencyMs ?? null,
      createdAt: new Date(),
    };
  }
}

const round10 = (n: number) => Math.round(n * 1e10) / 1e10;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
