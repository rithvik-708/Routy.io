import { requiredCapabilities } from "../models/capabilities.js";
import type { ModelRegistry } from "../models/model-registry.js";
import type { ModelConfig } from "../models/model.types.js";
import type { HealthView } from "../providers/health-tracker.js";
import { generateCandidates } from "./candidates/candidate-generator.js";
import { classifyTask } from "./classification/task-classifier.js";
import { estimateComplexity } from "./complexity/complexity-estimator.js";
import { buildDecision } from "./decision/decision-builder.js";
import { extractFeatures } from "./features/feature-extractor.js";
import { classifyTaskPhase } from "./lifecycle/task-phase-classifier.js";
import { applySessionAffinity } from "./session/session-affinity.js";
import type { RoutingPredictor } from "./prediction/prediction.types.js";
import { applyQualityGuard } from "./quality/quality-guard.js";
import type { QualityStore } from "./quality/quality-store.js";
import type { RoutingConfig } from "./routing.config.js";
import {
  COMPLEXITY_LEVELS,
  type AnalyzedRoutingRequest,
  type CandidateEvaluation,
  type ClassificationResult,
  type ComplexityResult,
  type RoutingDecision,
  type RoutingMode,
  type RoutingRequest,
  type SessionTaskAdjustment,
} from "./routing.types.js";
import { BalancedStrategy } from "./strategies/balanced.strategy.js";
import { CheapestEligibleStrategy } from "./strategies/cheapest.strategy.js";
import { FixedModelStrategy } from "./strategies/fixed.strategy.js";
import { QualityFirstStrategy } from "./strategies/quality-first.strategy.js";
import { ResearchStrategy } from "./strategies/research.strategy.js";
import { NoEligibleCandidatesError, StrategyCannotRankError, type RoutingStrategy } from "./strategies/routing-strategy.interface.js";
import type { RoutingStatsSource } from "./stats/routing-stats.js";

export interface RoutingEngineDeps {
  config: RoutingConfig;
  models: ModelRegistry;
  providerHealth: HealthView;
  modelHealth: HealthView;
  stats: RoutingStatsSource;
  quality: QualityStore;
  predictor: RoutingPredictor;
  isProviderAvailable: (providerId: string) => boolean;
}

/** No candidate satisfies the hard requirements. Carries every rejection for telemetry and the error message. */
export class NoEligibleModelError extends Error {
  constructor(
    readonly analyzed: AnalyzedRoutingRequest,
    readonly evaluations: CandidateEvaluation[],
    readonly decisionLatencyMs: number,
  ) {
    super("no eligible model satisfies the request's requirements");
    this.name = "NoEligibleModelError";
  }
}

/** The strategy refused to rank the eligible candidates (StrategyCannotRankError). Nothing is executed. */
export class StrategyUnavailableError extends NoEligibleModelError {
  constructor(
    analyzed: AnalyzedRoutingRequest,
    evaluations: CandidateEvaluation[],
    decisionLatencyMs: number,
    readonly strategy: string,
    readonly detail: string,
  ) {
    super(analyzed, evaluations, decisionLatencyMs);
    this.message = `routing strategy '${strategy}' cannot rank the eligible models: ${detail}`;
    this.name = "StrategyUnavailableError";
  }
}

export class RoutingTimeoutError extends Error {
  constructor(ms: number) {
    super(`routing decision exceeded ${ms} ms`);
    this.name = "RoutingTimeoutError";
  }
}

export interface StrategyInfo {
  name: string;
  description: string;
  available: boolean;
  detail?: string;
}

/**
 * Pure decision pipeline: features -> classification -> complexity -> candidates
 * -> strategy -> decision. Makes no provider calls (an optional predictor is the
 * only possible I/O, and only for the research strategy).
 */
export class RoutingEngine {
  private readonly strategies = new Map<string, RoutingStrategy>();

  constructor(private readonly deps: RoutingEngineDeps) {
    const cfg = deps.config;
    const balanced = new BalancedStrategy(cfg.balanced, cfg.unknownCost.penalty, cfg.safeDefaultModel);
    this.strategies.set("balanced", balanced);
    this.strategies.set("cheapest", new CheapestEligibleStrategy());
    this.strategies.set("quality_first", new QualityFirstStrategy(cfg.safeDefaultModel));
    this.strategies.set("fixed", new FixedModelStrategy());
    if (deps.predictor.enabled) this.strategies.set("research", new ResearchStrategy(deps.predictor, balanced, cfg.balanced.costWeight));
  }

  get config(): RoutingConfig {
    return this.deps.config;
  }

  releaseProbe(modelId: string): void {
    this.deps.modelHealth.releaseProbe(modelId);
  }

  hasStrategy(name: string): boolean {
    return this.strategies.has(name);
  }

  listStrategies(): StrategyInfo[] {
    const out: StrategyInfo[] = [...this.strategies.values()].map((s) => ({ name: s.name, description: s.description, available: true }));
    if (!this.strategies.has("research")) {
      out.push({ name: "research", description: "Learned predictor (MF / FLARE research model).", available: false, detail: this.deps.predictor.status().detail });
    }
    return out;
  }

  /** Feature extraction, classification and complexity. Synchronous and bounded. */
  analyze(request: RoutingRequest): AnalyzedRoutingRequest {
    const features = extractFeatures(request, this.deps.config.features);
    const task = applySessionTask(request, features.estimatedInputTokens.value, classifyTask(features), estimateComplexity(features, this.deps.config.complexity));
    const { classification, complexity } = task;
    const sessionTask = task.adjustment;
    const requirements = requiredCapabilities({
      stream: request.stream,
      tools: request.tools,
      messages: request.messages,
      documents: request.requiresDocuments,
      params: request.responseFormat ? { responseFormat: { type: request.responseFormat } as never } : {},
    });
    const lc = this.deps.config.lifecycle;
    const st = sessionTask ? { sessionTask } : {};
    if (!lc.enabled) return { ...request, analysis: { features, classification, complexity, requirements, ...st } };
    const phase = classifyTaskPhase(request.messages, {
      cfg: lc,
      hasTools: (request.tools?.length ?? 0) > 0,
      previousPhase: request.session?.previousPhase ?? null,
    });
    const qualityMultiplier = lc.phaseQualityMultiplier[phase.phase] ?? 1;
    return { ...request, analysis: { features, classification, complexity, requirements, phase: { ...phase, qualityMultiplier }, ...st } };
  }

  /**
   * `claimProbes`: the decision will be executed, so it may claim the single half-open
   * probe of a recovering model (the caller releases claims it does not use). Off for
   * evaluations that execute nothing (explain, shadow).
   *
   * `named`: the model the client asked for, when another may be served instead (mode routed). It
   * is evaluated with the others, registered or not, and the quality guard compares them to it.
   */
  async decide(
    request: RoutingRequest,
    opts: { mode: RoutingMode; strategy: string; decisionId: string; claimProbes?: boolean; named?: ModelConfig },
  ): Promise<RoutingDecision> {
    const t0 = performance.now();
    const strategy = this.strategies.get(opts.strategy);
    if (!strategy) throw new Error(`unknown routing strategy '${opts.strategy}'`);
    const analyzed = this.analyze(request);
    const probeTtl = this.deps.config.health.probeTimeoutMs;
    const gen = generateCandidates({
      ...(opts.claimProbes ? { claimProbe: (id: string) => this.deps.modelHealth.claimProbe(id, probeTtl) } : {}),
      request: analyzed,
      models: opts.named ? [...this.deps.models.listAll().filter((m) => m.id !== opts.named!.id), opts.named] : this.deps.models.listAll(),
      isProviderAvailable: this.deps.isProviderAvailable,
      modelHealth: (id) => this.deps.modelHealth.get(id),
      providerHealth: (id) => this.deps.providerHealth.get(id),
      stats: this.deps.stats.snapshot(),
      quality: this.deps.quality,
      cfg: this.deps.config,
    });
    try {
      const decision = await this.rank(request, analyzed, gen, strategy, opts, t0);
      return gen.probeClaims.length > 0 ? { ...decision, probeClaims: gen.probeClaims } : decision;
    } catch (err) {
      for (const id of gen.probeClaims) this.deps.modelHealth.releaseProbe(id);
      throw err;
    }
  }

  private async rank(
    request: RoutingRequest,
    analyzed: AnalyzedRoutingRequest,
    gen: ReturnType<typeof generateCandidates>,
    strategy: RoutingStrategy,
    opts: { mode: RoutingMode; decisionId: string; named?: ModelConfig },
    t0: number,
  ): Promise<RoutingDecision> {
    if (gen.candidates.length === 0) throw new NoEligibleModelError(analyzed, gen.evaluations, elapsed(t0));

    let selection;
    try {
      selection = await withTimeout(strategy.route(analyzed, gen.candidates), this.deps.config.routingTimeoutMs);
    } catch (err) {
      if (err instanceof NoEligibleCandidatesError) throw new NoEligibleModelError(analyzed, gen.evaluations, elapsed(t0));
      if (err instanceof StrategyCannotRankError) throw new StrategyUnavailableError(analyzed, gen.evaluations, elapsed(t0), strategy.name, err.detail);
      throw err;
    }
    if (selection.ranking.length === 0) throw new NoEligibleModelError(analyzed, gen.evaluations, elapsed(t0));

    if (opts.named) {
      // Before session affinity, so a session can only stay on a model the guard allows.
      selection = applyQualityGuard(selection, gen.evaluations, {
        modelId: opts.named.id,
        maxQualityDrop: this.deps.config.cloud.maxQualityDrop,
        requireMeasured: this.deps.config.cloud.requireMeasuredQuality,
      });
      if (selection.ranking.length === 0) throw new NoEligibleModelError(analyzed, gen.evaluations, elapsed(t0));
    }

    // Phase 3: session affinity re-orders the ELIGIBLE ranking only (hard constraints already applied).
    let sessionOutcome;
    if (request.session) {
      const phase = analyzed.analysis.phase;
      const applied = applySessionAffinity({
        selection,
        candidates: gen.candidates,
        evaluations: gen.evaluations,
        request: analyzed,
        ctx: request.session,
        cfg: this.deps.config.session,
        strategy: strategy.name,
        phase: phase ? { phase: phase.phase, confidence: phase.confidence } : undefined,
      });
      sessionOutcome = applied.outcome;
      selection = { ...selection, ranking: applied.ranking, reasons: [...selection.reasons, `session: ${applied.outcome.explanation}`] };
    }
    return buildDecision({
      decisionId: opts.decisionId,
      request: analyzed,
      mode: opts.mode,
      requestedStrategy: strategy.name,
      evaluations: gen.evaluations,
      candidates: gen.candidates,
      selection,
      notes: gen.notes,
      predictions: (selection as { predictions?: never }).predictions,
      decisionLatencyMs: elapsed(t0),
      ...(analyzed.analysis.phase ? { taskPhase: stripMultiplier(analyzed.analysis.phase) } : {}),
      ...(sessionOutcome ? { session: sessionOutcome } : {}),
    });
  }
}

/** An agent's request input dropped below this share of the session's recent peak, after a summarization turn: a compaction (R-52). */
const COMPACTION_INPUT_SHARE = 0.5;
const rank = (l: string) => (COMPLEXITY_LEVELS as readonly string[]).indexOf(l);

/**
 * R-52: a session is one task. In a session with affinity:
 * - every request estimates quality for the session's category (from its first agent turn), so
 *   the quality source (benchmark category or overall) does not change with each prompt;
 * - an agent turn that scores lower than the session's peak complexity keeps the peak: the task
 *   did not get easier because the conversation was compacted or the agent moved on to tests;
 * - an agent turn after a context compaction (input below half the recent peak, after a
 *   summarization turn) keeps the session's category: the summary prompt is not a new task.
 */
function applySessionTask(
  request: RoutingRequest,
  inputTokens: number,
  classification: ClassificationResult,
  complexity: ComplexityResult,
): { classification: ClassificationResult; complexity: ComplexityResult; adjustment?: SessionTaskAdjustment } {
  const ctx = request.session;
  const task = ctx?.task;
  if (!ctx || !task || ctx.affinity === "disabled") return { classification, complexity };
  const agent = (request.tools?.length ?? 0) > 0;
  const compactionDetected =
    agent && !task.compacted && task.summarizedSincePeak && task.peakInputTokens !== null && inputTokens < task.peakInputTokens * COMPACTION_INPUT_SHARE;
  const compacted = task.compacted || compactionDetected;
  const adjustment: SessionTaskAdjustment = { qualityCategory: task.category ?? classification.primaryCategory, compactionDetected, compacted };
  let cls = classification;
  if (agent && compacted && task.category && task.category !== classification.primaryCategory) {
    adjustment.keptCategoryFrom = classification.primaryCategory;
    cls = {
      ...classification,
      primaryCategory: task.category,
      secondaryCategories: [classification.primaryCategory, ...classification.secondaryCategories.filter((c) => c !== task.category)],
      signals: [...classification.signals, "session_category_after_compaction"],
    };
  }
  let cx = complexity;
  const peak = task.peakComplexity;
  if (agent && peak && rank(peak.level) > rank(complexity.level)) {
    adjustment.keptComplexityFrom = { level: complexity.level, score: complexity.score };
    cx = {
      ...complexity,
      level: peak.level,
      score: peak.score,
      reasons: [...complexity.reasons, `session: kept the task's peak complexity ${peak.level} (${peak.score}); this request alone scores ${complexity.level} (${complexity.score})`],
    };
  }
  return { classification: cls, complexity: cx, adjustment };
}

function stripMultiplier<T extends { qualityMultiplier: number }>(p: T): Omit<T, "qualityMultiplier"> {
  const { qualityMultiplier: _q, ...rest } = p;
  return rest;
}

const elapsed = (t0: number) => Math.round((performance.now() - t0) * 1000) / 1000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RoutingTimeoutError(ms)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
