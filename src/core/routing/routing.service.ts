import type { Logger } from "../../observability/logger.js";
import { measuredShadowDelta } from "./pricing/shadow-delta.js";
import type { RoutingTelemetryRecord, RoutingTelemetryService } from "../../observability/routing-telemetry.service.js";
import type { RequestTelemetry } from "../../observability/telemetry.service.js";
import type { TenantIds } from "../../observability/tenant-ids.js";
import { invalidRoutingControl, noEligibleModel, strategyUnavailable, type RoutyError } from "../../utils/errors.js";
import { newDecisionId } from "../../utils/ids.js";
import type { InferenceTracker } from "../inference/inference.tracker.js";
import { isMidStreamFailure } from "../inference/stream-failure.js";
import { isCutOffReply, LENGTH_TRUNCATION_CODE } from "../inference/truncation.js";
import { TOOL_CALL_AS_TEXT_CODE } from "../inference/text-tool-call.js";
import type { ChatMessage, ToolChoice, ToolDefinition } from "../inference/inference.types.js";
import { missingCapabilities, requiredCapabilities } from "../models/capabilities.js";
import type { ModelRegistry } from "../models/model-registry.js";
import type { ModelConfig } from "../models/model.types.js";
import { clipReasons } from "./decision/decision-builder.js";
import type { FallbackStep } from "./reliability/routing-fallback.js";
import { NoEligibleModelError, StrategyUnavailableError, type RoutingEngine } from "./routing.engine.js";
import { routingExecutes } from "./routing.types.js";

/** routing_decisions.routing_error for a decision that executed nothing. */
const refusalCode = (err: NoEligibleModelError) => (err instanceof StrategyUnavailableError ? "strategy_unavailable" : "no_eligible_model");
import type { CandidateEvaluation, ClientRoutingControls, RoutingConstraints, RoutingDecision, RoutingMode, RoutingRequest, TaskCategory } from "./routing.types.js";
import { PROVIDER_FAILURE_CODES, type RoutingStatsSource } from "./stats/routing-stats.js";
import type { SessionLease, SessionManager, SessionUnavailableReason } from "../sessions/session-manager.js";
import type { SessionAction, SessionRef } from "../sessions/session.types.js";
import type { SessionAffinityMode, TaskPhase } from "./routing.config.js";
import { buildSessionContext, preResponseFailures, summarizeContext, type SessionRoutingContext } from "./session/session-context.js";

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
  /** The wire format the request arrived in (telemetry). Default chat_completions. */
  apiFormat?: "chat_completions" | "responses" | "messages";
  /** Anthropic document blocks in the request (#136). */
  requiresDocuments?: boolean;
  /** Anthropic cache_control markers in the request: only the native Anthropic provider honours them. */
  usesPromptCache?: boolean;
  /** Routy Cloud: whose request this is (telemetry columns). */
  tenant?: TenantIds;
  /** Routy Cloud, over the daily limit: route as usual, but write no decision row. */
  unrecorded?: boolean;
}

/** Routy Cloud: the environment's settings, which replace the routing config's for this request. */
export interface RoutingOverrides {
  strategy: string;
  /** route: a request naming a model may be served by a cheaper one that passes the quality guard. */
  explicitModelMode: "fixed" | "shadow" | "route";
}

export interface ResolvedRouting {
  mode: RoutingMode;
  strategy: string;
  constraints: RoutingConstraints;
  /** Assigned up front so the inference row can reference it; null in fixed mode. */
  decisionId: string | null;
  /** Session affinity that applies if the request belongs to a session (auto mode only; else disabled). */
  affinity: SessionAffinityMode;
  /**
   * Explicit-model requests only: the client's opt-in fallback models (ids or aliases as
   * sent, validated against the policy here and against the registry by the API layer).
   */
  fallbackModels?: string[];
}

/**
 * Per-request session state threaded through routing and telemetry. `lease` is
 * null when the request has a session id but the session subsystem could not be
 * used (request-level routing, recorded as `unavailable`).
 */
export interface RequestSession {
  ref: SessionRef;
  lease: SessionLease | null;
  unavailableReason: SessionUnavailableReason | null;
  /** Filled in by routing; read when the request finishes. */
  action: SessionAction | null;
  reason: string | null;
  context: SessionRoutingContext | null;
  phase: TaskPhase | null;
  /** The request's fallback steps so far (set by the API layer); read when the request finishes. */
  chain?: () => readonly FallbackStep[];
  /** The task category routing classified the request as (R-52); recorded on the turn. */
  category?: TaskCategory | null;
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
  /** Phase 3: session manager (optional; without it every request is routed per request). */
  sessions?: SessionManager;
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

const HEALTH_ONLY_REASONS = new Set(["model_down", "low_success_rate", "provider_not_configured", "model_disabled"]);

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

  get sessions(): SessionManager | undefined {
    return this.deps.sessions;
  }

  /**
   * Start session tracking for a request that carries a session id. Never throws:
   * when the session subsystem is unavailable the request is routed per request.
   * Registers the finish listener that records the turn, so every started
   * request is accounted for (including ones that fail before inference).
   */
  async beginSession(tracker: InferenceTracker, ref: SessionRef, resolved: ResolvedRouting, input: RoutingInput, metadata?: Record<string, string>): Promise<RequestSession> {
    tracker.sessionId = ref.id;
    const rs: RequestSession = { ref, lease: null, unavailableReason: null, action: null, reason: null, context: null, phase: null };
    const mgr = this.deps.sessions;
    if (!mgr) {
      rs.unavailableReason = "disabled";
      rs.action = "unavailable";
      rs.reason = "session subsystem not configured";
      return rs;
    }
    const auto = routingExecutes(resolved.mode);
    const c = input.controls;
    const constraintNames = c
      ? (["maxCostUsd", "maxLatencyMs", "minQualityScore", "preferredProviders", "excludedProviders", "excludedModels"] as const).filter((k) => c[k] !== undefined)
      : [];
    const res = await mgr.begin(ref, {
      strategy: auto ? resolved.strategy : null,
      affinity: auto ? resolved.affinity : null,
      constraintNames: [...constraintNames],
      metadata,
    });
    if (!res.ok) {
      rs.unavailableReason = res.reason;
      rs.action = "unavailable";
      rs.reason = `session subsystem unavailable (${res.reason}): request-level routing`;
      this.deps.logger.warn({ requestId: input.requestId, sessionId: ref.id, reason: res.reason }, "session unavailable; routing per request");
    } else {
      rs.lease = res.lease;
      if (!auto) {
        rs.action = "no_affinity";
        rs.reason = `explicit model '${input.model}': session tracked, model used as requested`;
      }
    }
    tracker.metadata["session"] = { id: ref.id, source: ref.source };
    tracker.onFinish((t) => {
      if (!rs.lease) return;
      const routingMeta = tracker.metadata["routing"] as { fallbacks?: number; cutOffModels?: string[] } | undefined;
      const steps = routingMeta?.fallbacks ?? 0;
      // Only agent turns count as cut off (see isCutOffReply): a side request with a
      // small max_tokens (e.g. title generation) must not move the session.
      const truncated = isCutOffReply(t);
      const own = attemptTiming(t);
      // Attempts that failed before responding (R-47): their time belongs to the model that failed.
      const failedAttempts = (rs.chain?.() ?? [])
        .filter((s) => s.errorKind !== "length")
        .map((s) => ({
          model: s.fromModel,
          errorCode: s.errorCode,
          errorKind: s.errorKind,
          ...(s.latencyMs !== undefined ? { latencyMs: s.latencyMs } : {}),
          ...(s.rateLimitScope ? { rateLimitScope: s.rateLimitScope } : {}),
          // A per-model 429 with Retry-After holds that model for this session (R-48), from when it failed.
          ...(s.holdUntil !== undefined ? { holdUntil: s.holdUntil } : {}),
        }));
      mgr.recordTurn(rs.lease, {
        mode: resolved.mode,
        model: t.resolvedModel,
        provider: t.providerId,
        // R-54: a tool call written as text is a failed turn with its own code, though the reply was delivered.
        ok: t.status === "success" && !t.toolCallAsText,
        errorCode: t.toolCallAsText ? TOOL_CALL_AS_TEXT_CODE : t.errorCode,
        disconnected: t.clientDisconnected,
        // A key-wide 429 is not a failure of the model (R-43); a per-model one is.
        keyRateLimited: t.errorCode === "provider_rate_limited" && t.rateLimitScope !== "model",
        latencyMs: own.latencyMs,
        elapsedMs: t.latencyMs,
        inputTokens: t.usage.inputTokens,
        outputTokens: t.usage.outputTokens,
        reasoningTokens: t.usage.reasoningTokens ?? null,
        toolCalls: t.toolCallCount,
        fallbacks: steps,
        phase: rs.phase ?? null,
        action: rs.action,
        truncated,
        midStreamFailure: isMidStreamFailure(t),
        ...(routingMeta?.cutOffModels?.length ? { cutOffDiscarded: routingMeta.cutOffModels } : {}),
        ...(failedAttempts.length ? { failedAttempts } : {}),
        ...(rs.category ? { category: rs.category } : {}),
      });
    });
    return rs;
  }

  isAutoModel(model: string): boolean {
    return this.config.enabled && this.config.autoModelIds.includes(model);
  }

  /** Decide the mode, strategy and effective constraints. Throws 400 for invalid or disallowed controls. */
  resolve(input: RoutingInput, overrides?: RoutingOverrides): ResolvedRouting {
    const cfg = this.config;
    const explicitModelMode = overrides?.explicitModelMode ?? cfg.explicitModelMode;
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
      } else if (cfg.enabled && explicitModelMode === "shadow" && c?.mode !== "fixed") {
        mode = sampleFraction(input.requestId) < cfg.shadowSampleRate ? "shadow" : "fixed";
      } else if (cfg.enabled && explicitModelMode === "route" && c?.mode !== "fixed") {
        mode = "routed";
      } else {
        mode = "fixed";
      }
      const routingCanApply = c?.mode === "shadow" || (cfg.enabled && explicitModelMode !== "fixed" && c?.mode !== "fixed");
      if ((hasConstraints || c?.strategy) && !routingCanApply) {
        throw invalidRoutingControl(
          `Routing strategy and constraints apply only to model '${cfg.autoModelIds[0]}' (or routing.mode 'shadow'); '${input.model}' is used as requested.`,
        );
      }
    }

    let strategy: string = overrides?.strategy ?? cfg.defaultStrategy;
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
    let affinity: SessionAffinityMode = "disabled";
    if (c?.sessionAffinity !== undefined) {
      if (!auto) {
        throw invalidRoutingControl(`routing.session_affinity applies only to model '${cfg.autoModelIds[0]}'; '${input.model}' is used as requested.`, "routing.session_affinity");
      }
      if (!cfg.policy.allowClientAffinity) throw invalidRoutingControl("Clients may not set session affinity on this gateway.", "routing.session_affinity");
      affinity = c.sessionAffinity;
    } else if (routingExecutes(mode)) {
      const chat = (input.tools?.length ?? 0) === 0;
      affinity = chat && cfg.session.chatDefaultAffinity ? cfg.session.chatDefaultAffinity : cfg.session.defaultAffinity;
    }
    const fallbackModels = this.resolveFallbackModels(input.model, auto, c?.fallbackModels);
    return {
      mode,
      strategy,
      constraints: this.effectiveConstraints(c),
      decisionId: mode === "fixed" ? null : newDecisionId(),
      affinity,
      ...(fallbackModels ? { fallbackModels } : {}),
    };
  }

  /**
   * Policy checks for routing.fallback_models. An explicit model is never replaced unless
   * the client lists the replacements itself; controls the gateway cannot honour are
   * rejected, never silently ignored.
   */
  private resolveFallbackModels(model: string, auto: boolean, requested: string[] | undefined): string[] | undefined {
    if (requested === undefined) return undefined;
    const cfg = this.config;
    const param = "routing.fallback_models";
    if (auto) {
      throw invalidRoutingControl(`routing.fallback_models applies only to an explicit model; '${model}' already falls back to the next-ranked model.`, param);
    }
    if (!cfg.policy.allowClientFallbackModels) throw invalidRoutingControl("Clients may not set fallback models on this gateway.", param);
    if (!cfg.fallback.enabled) throw invalidRoutingControl("Fallback is disabled on this gateway.", param);
    if (requested.length > cfg.fallback.maxAttempts) {
      throw invalidRoutingControl(`At most ${cfg.fallback.maxAttempts} fallback model(s) are allowed on this gateway (fallback.maxAttempts).`, param);
    }
    return requested;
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

  toRoutingRequest(input: RoutingInput, resolved: ResolvedRouting, session?: SessionRoutingContext | null): RoutingRequest {
    return {
      ...(session ? { session } : {}),
      requestId: input.requestId,
      messages: input.messages,
      requestedModel: input.model,
      stream: input.stream,
      ...(input.tools ? { tools: input.tools } : {}),
      ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
      ...(input.responseFormat ? { responseFormat: input.responseFormat } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      // Replacing a named model must not silently lose its prompt caching: stay on a provider that has it.
      ...(input.requiresDocuments || (resolved.mode === "routed" && input.usesPromptCache) ? { requiresDocuments: true } : {}),
      constraints: resolved.constraints,
    };
  }

  /**
   * Intelligent mode. Routing failures (engine error, timeout) fall back to the safe
   * default model and are recorded; "no eligible model" is a client-visible error.
   */
  async planIntelligent(input: RoutingInput, resolved: ResolvedRouting, session?: RequestSession | null): Promise<IntelligentPlan> {
    return this.plan(input, resolved, session ?? null);
  }

  /**
   * Routed mode: the client named a model, and another one is served only if it passes the
   * quality guard. `models` is then [that model, the named one]: whatever goes wrong before a
   * response goes back to the named model. Never throws: without a usable decision the named
   * model is served, as if there were no routing.
   */
  async planRouted(input: RoutingInput, resolved: ResolvedRouting, named: ModelConfig, session?: RequestSession | null): Promise<IntelligentPlan> {
    return this.plan(input, resolved, session ?? null, named);
  }

  private plan(input: RoutingInput, resolved: ResolvedRouting, session: RequestSession | null, named?: ModelConfig): Promise<IntelligentPlan> {
    const lease = session?.lease;
    const mgr = this.deps.sessions;
    if (!lease || !mgr) return this.planInner(input, resolved, session, named);
    // Serialize the session-dependent part per session: context -> decide -> commit.
    return mgr.withLock(lease.ref.id, () => this.planInner(input, resolved, session, named));
  }

  private async planInner(input: RoutingInput, resolved: ResolvedRouting, session: RequestSession | null, named?: ModelConfig): Promise<IntelligentPlan> {
    const decisionId = resolved.decisionId!;
    const maxModels = 1 + (this.config.fallback.enabled ? this.config.fallback.maxAttempts : 0);
    const lease = session?.lease ?? null;
    const ctx = lease ? buildSessionContext(lease, resolved.affinity, this.config.session.switching.maxTurnLatencyMs) : null;
    if (session) session.context = ctx;
    try {
      const decision = await this.deps.engine.decide(this.toRoutingRequest(input, resolved, ctx), {
        mode: resolved.mode,
        strategy: resolved.strategy,
        decisionId,
        claimProbes: true,
        ...(named ? { named } : {}),
      });
      if (session && decision.taskPhase) session.phase = decision.taskPhase.phase;
      if (session) session.category = decision.taskCategory;
      // R-52: an agent turn tells the session about its task (category, peak complexity, compaction).
      if (lease && this.deps.sessions && (input.tools?.length ?? 0) > 0 && resolved.affinity !== "disabled") {
        this.deps.sessions.noteTask(lease, {
          category: decision.taskCategory,
          complexity: { level: decision.complexityDetail.level, score: decision.complexityDetail.score },
          compactionDetected: decision.sessionTask?.compactionDetected === true,
        });
      }
      if (session && decision.session) {
        session.action = decision.session.action;
        session.reason = `${decision.session.reasonCode}: ${decision.session.explanation}`.slice(0, 300);
        if (lease && decision.session.commit && this.deps.sessions) {
          this.deps.sessions.commit(lease, {
            action: decision.session.action,
            model: decision.selectedModel,
            provider: decision.selectedProvider,
            complexity: decision.complexity,
          });
        }
      }
      const ranked = decision.ranking.flatMap((id) => {
        const m = id === named?.id ? named : this.deps.models.find(id);
        return m ? [m] : [];
      });
      const models = !named ? ranked.slice(0, maxModels) : ranked[0]?.id === named.id ? [named] : [...ranked.slice(0, 1), named];
      // A probe claimed for a recovering model this request will not try goes back.
      for (const id of decision.probeClaims ?? []) {
        if (!models.some((m) => m.id === id)) this.deps.engine.releaseProbe(id);
      }
      return { decision, models, routingError: null };
    } catch (err) {
      if (named) {
        // The session keeps its state: this turn says nothing about its preferred model.
        if (session) {
          session.action = "no_affinity";
          session.reason = `no routing decision: served the named model ${named.id}`;
        }
        const refused = err instanceof NoEligibleModelError;
        if (!refused) this.deps.logger.warn({ err, requestId: input.requestId, decisionId }, "routing engine failed; serving the named model");
        return { decision: null, models: [named], routingError: refused ? refusalCode(err) : `${(err as Error).name}: ${(err as Error).message}`.slice(0, 300) };
      }
      if (err instanceof NoEligibleModelError) {
        const routyErr = this.refusalError(err);
        this.recordNotExecuted(input, resolved, err, routyErr, session);
        throw routyErr;
      }
      const safe = this.safeFallbackModels(input, resolved.constraints);
      this.deps.logger.warn({ err, requestId: input.requestId, decisionId }, "routing engine failed; using safe default model");
      if (session) {
        session.action = "no_affinity";
        session.reason = "routing engine failed: safe default model, session affinity not applied";
      }
      if (safe.length === 0) {
        const routyErr = noEligibleModel("the routing engine failed and no safe default model can serve this request.", true);
        throw routyErr;
      }
      return { decision: null, models: safe.slice(0, maxModels), routingError: `${(err as Error).name}: ${(err as Error).message}`.slice(0, 300) };
    }
  }

  /**
   * The session outcome implied by a pre-response fallback, or null. Pure: reads session state and
   * changes nothing. When the session's preferred model failed in this request and another model
   * served it, that is a forced switch, and `adopt` says whether the executed model becomes the
   * preferred one when the request finishes:
   * - a single transient failure, a per-model 429 with no other pre-response failure of the
   *   preferred model in the recent window, keeps the preferred model (R-48): one 429 must not
   *   cause two model changes (to the fallback, and back once the cooldown allows);
   * - any other failure, or a repeated one, adopts the executed model, as before.
   * When the preferred model did not fail in this request (it was held, so the decision sent the
   * turn elsewhere without committing), nothing changes. The reason also names the switch the
   * fallback overrode, if the decision had just made one.
   */
  fallbackSessionOutcome(
    session: RequestSession | null | undefined,
    resolved: ResolvedRouting,
    plan: IntelligentPlan,
    steps: readonly FallbackStep[],
    executedModel: string | null | undefined,
  ): { action: "forced_switch"; reason: string; adopt: boolean } | null {
    if (!session?.lease || !this.deps.sessions || steps.length === 0 || !executedModel) return null;
    if (resolved.affinity === "disabled" || plan.decision?.session?.action === "no_anchor") return null;
    const current = session.lease.state.currentModel;
    if (current === null || current === executedModel) return null;
    const own = steps.filter((s) => s.fromModel === current);
    if (own.length === 0) return null;
    const last = own[own.length - 1]!;
    const d = plan.decision?.session;
    const overrode = d && d.commit && (d.action === "switch" || d.action === "forced_switch") ? `; overrode ${d.action} (${d.reasonCode}) ${d.previousModel ?? "none"} -> ${d.selectedModel}` : "";
    const transient = own.every((s) => s.errorKind === "rate_limit" && s.rateLimitScope === "model");
    // Earlier turns only: when the request finishes, its own turn (this failure) is already recorded.
    const earlier = session.lease.state.recent.filter((t) => t.requestNumber !== session.lease!.requestNumber);
    if (transient && this.config.session.switching.avoidFailedModels && !preResponseFailures(earlier, Date.now()).failedModels.includes(current)) {
      const hold = last.retryAfterSeconds ? `, held for ${last.retryAfterSeconds} s (Retry-After)` : "";
      return {
        action: "forced_switch",
        reason: `fallback:${last.errorCode}: preferred model ${current} was rate-limited (per model) before responding; ${executedModel} served this turn; ${current} stays preferred (first failure in the recent window${hold})${overrode}`,
        adopt: false,
      };
    }
    const what = last.errorCode === LENGTH_TRUNCATION_CODE ? "reply was cut off at the token limit and discarded" : "failed before responding";
    return {
      action: "forced_switch",
      reason: `fallback:${last.errorCode}: preferred model ${what}; ${executedModel} served the request and is now preferred${overrode}`,
      adopt: true,
    };
  }

  /**
   * Make the session action reported in response headers match a pre-response fallback.
   * Reporting only: the executed model is still adopted by the finish handler, as before.
   */
  noteFallbackForHeaders(
    session: RequestSession | null,
    resolved: ResolvedRouting,
    plan: IntelligentPlan,
    steps: readonly FallbackStep[],
    executedModel: string,
  ): void {
    const outcome = this.fallbackSessionOutcome(session, resolved, plan, steps, executedModel);
    if (outcome && session) {
      session.action = outcome.action;
      session.reason = outcome.reason;
    }
  }

  /** Record the routing row when the request finishes (actual usage, cost, fallback). */
  attachIntelligent(
    tracker: InferenceTracker,
    input: RoutingInput,
    resolved: ResolvedRouting,
    plan: IntelligentPlan,
    chain: () => FallbackStep[],
    session?: RequestSession | null,
    /** Routed mode: the model the client named. */
    named?: ModelConfig,
  ): void {
    tracker.onFinish((t) => {
      this.observe(t, plan.decision?.taskCategory);
      const steps = chain();
      // Fallback served the request with another model: it becomes the session's preferred model.
      const outcome = this.fallbackSessionOutcome(session, resolved, plan, steps, t.resolvedModel);
      if (outcome && session?.lease && this.deps.sessions && t.resolvedModel) {
        if (outcome.adopt) this.deps.sessions.adoptExecutedModel(session.lease, t.resolvedModel, t.providerId);
        session.action = outcome.action;
        session.reason = outcome.reason.slice(0, 300);
      }
      this.observeFallbackFailures(steps, plan.decision?.taskCategory);
      if (input.unrecorded) return;
      this.deps.telemetry.track(
        Promise.resolve(
          this.buildRecord({
            input,
            resolved,
            decision: plan.decision,
            executedModel: t.resolvedModel,
            routingError: plan.routingError,
            ...(named ? { named } : {}),
            fallbackChain: steps,
            outcome: t,
            session: session ?? null,
          }),
        ),
        input.tenant,
      );
    });
  }

  /**
   * Shadow mode: evaluate routing off the request path (after dispatch), never
   * executing anything. Failures are recorded and never affect the request.
   */
  attachShadow(
    tracker: InferenceTracker,
    input: RoutingInput,
    resolved: ResolvedRouting,
    actualModelId: string,
    session?: RequestSession | null,
    chain: () => FallbackStep[] = () => [],
  ): void {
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
          const steps = chain();
          this.observeFallbackFailures(steps);
          return this.buildRecord({
            input,
            resolved,
            decision,
            // An opt-in fallback model may have served the request instead of the requested one.
            executedModel: t.resolvedModel ?? actualModelId,
            shadowBaselineModel: actualModelId,
            routingError: d instanceof Error ? (d instanceof NoEligibleModelError ? refusalCode(d) : `${d.name}: ${d.message}`.slice(0, 300)) : null,
            fallbackChain: steps,
            outcome: t,
            noEligible: d instanceof NoEligibleModelError ? d : undefined,
            session: session ?? null,
          });
        }),
        input.tenant,
      );
    });
  }

  /**
   * Fixed mode with no shadow evaluation: only feed latency/reliability stats, including
   * attempts that failed before an opt-in fallback model served the request.
   */
  attachFixed(tracker: InferenceTracker, chain: () => FallbackStep[] = () => []): void {
    tracker.onFinish((t) => {
      this.observe(t, undefined);
      this.observeFallbackFailures(chain());
    });
  }

  /**
   * Attempts recovered by fallback have no telemetry row of their own: count them as
   * provider failures, except a discarded cut-off reply, which was a successful call that
   * is only evidence of truncation. A timed-out attempt is also a latency sample of the
   * model that timed out, with the time it took (R-47): that wait is its, not the latency of
   * the model that then served the request.
   */
  private observeFallbackFailures(steps: readonly FallbackStep[], category?: TaskCategory): void {
    for (const s of steps) {
      // A 429 of either scope is capacity, not reply reliability: success rates and health
      // never count it (R-16). Per-model 429s act through fallback and the session (R-43).
      if (s.errorKind === "rate_limit") continue;
      // A discarded reply that was cut off or wrote its tool call as text: a successful call that
      // is only evidence about the reply's quality (R-54), like a cut-off.
      const textToolCall = s.errorCode === TOOL_CALL_AS_TEXT_CODE;
      const cutOff = s.errorCode === LENGTH_TRUNCATION_CODE || textToolCall;
      const timedOut = s.errorCode === "provider_timeout" && s.latencyMs !== undefined;
      this.deps.stats.observe({
        modelId: s.fromModel,
        ...(cutOff && category ? { category } : {}),
        success: cutOff,
        providerFailure: !cutOff,
        ...(timedOut ? { timedOut: true } : {}),
        latencyMs: timedOut ? s.latencyMs! : 0,
        ttftMs: null,
        generationMs: null,
        outputTokens: null,
        timestamp: Date.now(),
        ...(cutOff ? { agentTurn: true, truncated: !textToolCall, truncationOnly: true, ...(textToolCall ? { toolCallAsText: true } : {}) } : {}),
      });
    }
  }

  private observe(t: RequestTelemetry, category: TaskCategory | undefined): void {
    if (!t.resolvedModel || t.clientDisconnected) return;
    const own = attemptTiming(t);
    this.deps.stats.observe({
      modelId: t.resolvedModel,
      ...(category ? { category } : {}),
      success: t.status === "success",
      providerFailure: t.errorCode !== null && PROVIDER_FAILURE_CODES.has(t.errorCode),
      timedOut: t.errorCode === "provider_timeout",
      // The served attempt's own time (R-47): attempts that failed before it are not this model's.
      latencyMs: own.latencyMs,
      ttftMs: own.ttftMs,
      generationMs: t.generationMs,
      inputTokens: t.usage.inputTokens,
      outputTokens: t.usage.outputTokens,
      timestamp: Date.now(),
      agentTurn: t.requestHadTools,
      truncated: isCutOffReply(t),
      ...(t.toolCallAsText ? { toolCallAsText: true } : {}),
    });
  }

  private safeFallbackModels(input: RoutingInput, constraints: RoutingConstraints): ModelConfig[] {
    const reqs = requiredCapabilities({
      stream: input.stream,
      tools: input.tools,
      messages: input.messages,
      documents: input.requiresDocuments,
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

  /** The client-facing error for a decision that executes nothing: no eligible model, or a strategy that cannot rank. */
  refusalError(err: NoEligibleModelError): RoutyError {
    return err instanceof StrategyUnavailableError ? strategyUnavailable(err.strategy, err.detail) : this.noEligibleError(err.evaluations);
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

  private recordNotExecuted(input: RoutingInput, resolved: ResolvedRouting, err: NoEligibleModelError, routyErr: RoutyError, session: RequestSession | null): void {
    if (input.unrecorded) return;
    this.deps.telemetry.track(
      Promise.resolve(
        this.buildRecord({
          input,
          resolved,
          decision: null,
          executedModel: null,
          routingError: refusalCode(err),
          fallbackChain: [],
          outcome: null,
          noEligible: err,
          notExecuted: { httpStatus: routyErr.status, errorCode: routyErr.code },
          session,
        }),
      ),
      input.tenant,
    );
  }

  private buildRecord(o: {
    input: RoutingInput;
    resolved: ResolvedRouting;
    decision: RoutingDecision | null;
    executedModel: string | null;
    /** Shadow mode: the model the client chose, which routing is compared against (default: executedModel). */
    shadowBaselineModel?: string;
    /** Routed mode: the model the client named, which the served one is compared against. */
    named?: ModelConfig;
    routingError: string | null;
    fallbackChain: FallbackStep[];
    outcome: RequestTelemetry | null;
    noEligible?: NoEligibleModelError | undefined;
    notExecuted?: { httpStatus: number; errorCode: string };
    session?: RequestSession | null;
  }): RoutingTelemetryRecord {
    const d = o.decision;
    const analysis = o.noEligible?.analyzed.analysis;
    const cls = d?.classification ?? analysis?.classification;
    const cx = d?.complexityDetail ?? analysis?.complexity;
    const selectedPrediction = d?.prediction?.predictions.find((p) => p.modelId === d.selectedModel);

    let shadowAgreement: boolean | null = null;
    let costDelta: number | null = null;
    let costDeltaSource: "measured" | "estimated" | null = null;
    let latencyDelta: number | null = null;
    let qualityDelta: number | null = null;
    const baseline = o.shadowBaselineModel ?? o.executedModel;
    if (o.resolved.mode === "shadow" && d && baseline) {
      shadowAgreement = d.selectedModel === baseline;
      const sel = d.candidateModels.find((c) => c.modelId === d.selectedModel);
      const act = d.candidateModels.find((c) => c.modelId === baseline);
      // Measured first: the executed call's real usage priced at both models' prices (#138).
      const executed = o.executedModel ? this.deps.models.find(o.executedModel) : undefined;
      // A model outside the registry (Routy Cloud forwards any model the provider serves): the price its own cost was estimated with.
      const executedPricing = executed ? executed.pricing : o.outcome?.pricingSnapshot;
      const measured = measuredShadowDelta(o.outcome?.usage, this.deps.models.find(d.selectedModel)?.pricing, executedPricing);
      if (measured !== null) {
        costDelta = measured;
        costDeltaSource = "measured";
      }
      if (sel && act) {
        if (costDelta === null && sel.estimatedCostUsd !== undefined && act.estimatedCostUsd !== undefined) {
          costDelta = round10(sel.estimatedCostUsd - act.estimatedCostUsd);
          costDeltaSource = "estimated";
        }
        if (sel.estimatedLatencyMs !== undefined && act.estimatedLatencyMs !== undefined) latencyDelta = sel.estimatedLatencyMs - act.estimatedLatencyMs;
        if (sel.qualityScore !== undefined && act.qualityScore !== undefined) qualityDelta = round6(sel.qualityScore - act.qualityScore);
      }
    }
    const t = o.outcome;
    if (o.named && o.executedModel) {
      // Measured: the served call's own tokens, at its price minus at the named model's (negative = saved).
      shadowAgreement = o.executedModel === o.named.id;
      costDelta = shadowAgreement ? 0 : measuredShadowDelta(t?.usage, t?.pricingSnapshot, o.named.pricing);
      if (costDelta !== null) costDeltaSource = "measured";
    }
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
      shadowCostDeltaSource: costDeltaSource,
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
      sessionId: o.session?.ref.id ?? null,
      sessionAction: o.resolved.mode === "shadow" ? (o.session ? "no_affinity" : null) : (o.session?.action ?? null),
      sessionReason: o.resolved.mode === "shadow" ? null : (o.session?.reason ?? null),
      taskPhase: d?.taskPhase?.phase ?? analysis?.phase?.phase ?? null,
      taskPhaseConfidence: d?.taskPhase?.confidence ?? analysis?.phase?.confidence ?? null,
      sessionContext: o.session?.context ? summarizeContext(o.session.context) : null,
      sessionRequestNumber: o.session?.lease?.requestNumber ?? null,
      sessionStartedAt: o.session?.lease?.state.createdAt ?? null,
      apiFormat: o.input.apiFormat ?? "chat_completions",
      ...(o.input.tenant ? { tenant: o.input.tenant } : {}),
      createdAt: new Date(),
    };
  }
}

/**
 * The model's own timing for a finished request (R-47): the served attempt's generation time
 * and time to first token, not the client-visible totals, which include attempts that failed
 * before a fallback. Falls back to the totals when the attempt was never timed.
 */
export function attemptTiming(t: Pick<RequestTelemetry, "latencyMs" | "generationMs" | "timeToFirstTokenMs" | "attemptTtftMs">): {
  latencyMs: number;
  ttftMs: number | null;
} {
  return { latencyMs: t.generationMs ?? t.latencyMs, ttftMs: t.attemptTtftMs !== undefined ? t.attemptTtftMs : t.timeToFirstTokenMs };
}

const round10 = (n: number) => Math.round(n * 1e10) / 1e10;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
