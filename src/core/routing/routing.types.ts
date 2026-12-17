/**
 * Provider-neutral routing types. Nothing here depends on the OpenAI wire format:
 * an API adapter turns its request into a RoutingRequest, and the routing engine
 * returns a RoutingDecision that the existing InferenceService executes.
 */
import type { ChatMessage, ToolChoice, ToolDefinition } from "../inference/inference.types.js";
import type { CapabilityRequirements } from "../models/capabilities.js";
import type { ModelConfig, ModelPricing } from "../models/model.types.js";
import type { RequestFeatures } from "./features/feature.types.js";
import type { TaskPhaseResult } from "./lifecycle/task-phase-classifier.js";
import type { SessionRoutingContext } from "./session/session-context.js";
import type { SessionRoutingOutcome } from "./session/session-affinity.js";
import type { SessionAffinityMode } from "./routing.config.js";

/**
 * intelligent: the client asked for "auto". routed: it named a model, and routing may serve a
 * cheaper one that passes the quality guard (Routy Cloud, mode auto).
 */
export type RoutingMode = "fixed" | "intelligent" | "shadow" | "routed";

/** Routing decides which model is executed (in shadow mode it only records what it would do). */
export const routingExecutes = (mode: RoutingMode): boolean => mode === "intelligent" || mode === "routed";

export const TASK_CATEGORIES = [
  "simple_qa",
  "general_reasoning",
  /** Deprecated (issue #7): never produced by the classifier any more. Kept so existing configs and stored decisions still parse. */
  "coding",
  "code_generation",
  "code_debugging",
  "code_review",
  "mathematics",
  "summarization",
  "data_extraction",
  "tool_orchestration",
  "long_context",
  "structured_output",
  "unknown",
] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export const COMPLEXITY_LEVELS = ["low", "medium", "high", "very_high"] as const;
export type ComplexityLevel = (typeof COMPLEXITY_LEVELS)[number];

export interface RoutingConstraints {
  maxEstimatedCostUsd?: number;
  maxLatencyMs?: number;
  minQualityScore?: number;
  requireStreaming?: boolean;
  requireToolCalling?: boolean;
  requireJsonMode?: boolean;
  preferredProviderIds?: string[];
  excludedProviderIds?: string[];
  excludedModelIds?: string[];
}

/** Per-request routing controls from the client (validated by the API layer). */
export interface ClientRoutingControls {
  mode?: Exclude<RoutingMode, "routed">;
  strategy?: "balanced" | "cheapest" | "quality_first" | "research";
  maxCostUsd?: number;
  maxLatencyMs?: number;
  minQualityScore?: number;
  preferredProviders?: string[];
  excludedProviders?: string[];
  excludedModels?: string[];
  /** Phase 3: session affinity for this request (sessions only). */
  sessionAffinity?: SessionAffinityMode;
  /** Opt-in pre-response fallback models for an explicit model, in order. */
  fallbackModels?: string[];
}

export interface RoutingRequest {
  requestId: string;
  /** In memory only. Never persisted or logged by the routing layer. */
  messages: ChatMessage[];
  requestedModel?: string;
  stream: boolean;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  responseFormat?: "text" | "json_object" | "json_schema";
  maxTokens?: number;
  constraints: RoutingConstraints;
  metadata?: Record<string, unknown>;
  /** Phase 3: structured session context (no conversation content). Absent = request-level routing. */
  session?: SessionRoutingContext;
  /** The request has Anthropic document blocks: only models with the documents capability qualify (#136). */
  requiresDocuments?: boolean;
}

// ---- Analysis results ----------------------------------------------------------------

export interface ClassificationResult {
  primaryCategory: TaskCategory;
  secondaryCategories: TaskCategory[];
  /**
   * Heuristic confidence in [0,1]: margin between the top two category scores
   * combined with the strength of the top score. NOT a calibrated probability.
   */
  confidence: number;
  confidenceKind: "heuristic";
  signals: string[];
  scores: Partial<Record<TaskCategory, number>>;
}

export interface ComplexityResult {
  level: ComplexityLevel;
  /** Transparent weighted sum of signal contributions (see routing config). */
  score: number;
  /** Heuristic: distance of the score from the nearest level threshold. Not calibrated. */
  confidence: number;
  confidenceKind: "heuristic";
  reasons: string[];
}

export interface AnalyzedRoutingRequest extends RoutingRequest {
  analysis: {
    features: RequestFeatures;
    classification: ClassificationResult;
    complexity: ComplexityResult;
    requirements: CapabilityRequirements;
    /** Phase 3: agent task phase (heuristic) and its configured quality multiplier. */
    phase?: TaskPhaseResult & { qualityMultiplier: number };
    /** What the session's task changed in this analysis (R-52); absent outside a session. */
    sessionTask?: SessionTaskAdjustment;
  };
}

/**
 * R-52: how the session's task shaped this request's analysis. An agent turn keeps the session's
 * peak complexity when it alone scores lower, and after a context compaction keeps the session's
 * category; every request in the session estimates quality for the session's category, so the
 * quality source (category or overall) stays the same.
 */
export interface SessionTaskAdjustment {
  /** The category quality is estimated for. */
  qualityCategory: TaskCategory;
  /** This request is the first after a context compaction (input dropped by more than half after a summarization turn). */
  compactionDetected: boolean;
  /** A compaction happened in this session, on this request or before. */
  compacted: boolean;
  /** The category the request alone was classified as, when the session's was kept. */
  keptCategoryFrom?: TaskCategory;
  /** The complexity the request alone scored, when the session's peak was kept. */
  keptComplexityFrom?: { level: ComplexityLevel; score: number };
}

// ---- Candidates ------------------------------------------------------------------------

export interface OutputLengthEstimate {
  expectedTokens: number;
  lowerBound: number;
  upperBound: number;
  /** Heuristic confidence, not calibrated. */
  confidence: number;
  source: "heuristic" | "historical" | "session" | "model";
}

export interface CostEstimate {
  /** Point estimate; undefined when pricing is unknown (never 0). */
  expectedUsd?: number;
  lowerUsd?: number;
  upperUsd?: number;
  known: boolean;
  pricingVersion?: string;
}

export interface LatencyEstimate {
  expectedMs: number;
  source: "historical" | "historical_p50" | "config_fallback";
  sampleCount: number;
  /**
   * The prompt-size part of the estimate: perInputTokenMs x input tokens from the model's
   * TTFT regression (historical), or from the fallback prior (config_fallback). Absent when
   * the TTFT median was used.
   */
  inputTermMs?: number;
  /**
   * config_fallback only: the model's own configured estimate, when ranking used a higher
   * one because other eligible models have measured latency (expectedMs is then the median
   * of their estimates, R-39). An unobserved model is never ranked faster than the typical
   * measured one on a guess.
   */
  imputedFromMs?: number;
  /** Multiplier applied for degraded/down health (1 = none). */
  healthPenaltyFactor: number;
  /**
   * The model's median whole-request latency from its history, without the health penalty
   * and independent of this request's size. Absent without enough history.
   */
  typicalTurnMs?: number;
  /**
   * historical only: the model's decode time per output token (1000 / median tokens per
   * second), without the health penalty. Lets a turn's time be judged against its output size,
   * and two models be compared at the same output length (R-53).
   */
  decodeMsPerToken?: number;
  /**
   * historical only: the time-to-first-token part of this estimate (the prompt-size fit at this
   * request's size, else the median), without the health penalty: the time a turn takes
   * besides decoding its output (R-53).
   */
  ttftMs?: number;
}

export interface QualityEstimate {
  /** The score routing uses: the source's score, after the cut-off adjustment when there is one. */
  score: number;
  source: "live_category" | "live_overall" | "benchmark_dev_category" | "benchmark_dev_overall" | "tier_heuristic" | "predictor";
  sampleCount: number;
  /** Present when `score` was scaled by the model's recent cut-off rate. */
  truncation?: QualityTruncationAdjustment;
}

export interface QualityTruncationAdjustment {
  /** The source's score before the adjustment. */
  rawScore: number;
  rate: number;
  sampleCount: number;
  /** Which cut-off rate was used: the request's task category, or the model overall. */
  scope: "category" | "model";
}

export type Availability = "available" | "degraded" | "unavailable";

export interface ModelCandidate {
  modelId: string;
  providerId: string;
  capabilities: ModelConfig["capabilities"];
  pricing?: ModelPricing;
  estimatedInputTokens: number;
  estimatedOutputTokens?: number;
  estimatedCostUsd?: number;
  estimatedLatencyMs?: number;
  historicalQualityScore?: number;
  availability: Availability;

  // Routy detail used by strategies and telemetry.
  model: ModelConfig;
  output: OutputLengthEstimate;
  cost: CostEstimate;
  latency: LatencyEstimate;
  quality?: QualityEstimate;
  /**
   * Share of recent calls that did not fail for provider reasons. With fewer than
   * stats.minSamples calls it is imputed (R-49, see successRateSource); undefined only when no
   * eligible candidate has enough history to impute from.
   */
  successRate?: number;
  /**
   * Where successRate comes from: the model's own calls (observed, at least stats.minSamples),
   * its few calls blended with the reference rate (shrunk), or the reference rate alone
   * (imputed: no calls). The reference is the lowest observed rate among the eligible
   * candidates, so a model without history never ranks as more reliable than a measured one.
   */
  successRateSource?: "observed" | "shrunk" | "imputed";
  /**
   * Operator-declared relative cost (routing config `models.<id>.relativeCost`), when set:
   * `units` = relativeCost x (estimated input + expected output tokens). A proxy, not money.
   */
  costProxy?: { relativeCost: number; units: number };
  /** True when kept despite being down because nothing else was eligible. */
  keptDespiteDown?: boolean;
}

export type RejectionReason =
  | "model_disabled"
  | "provider_not_configured"
  | "model_excluded"
  | "provider_excluded"
  | "missing_capability:streaming"
  | "missing_capability:tool_calling"
  | "missing_capability:json_mode"
  | "missing_capability:vision"
  | "missing_capability:documents"
  | "context_window_exceeded"
  | "model_down"
  | "low_success_rate"
  | "cost_unknown_under_cost_constraint"
  | "cost_exceeds_limit"
  | "latency_exceeds_limit"
  | "quality_unknown_under_quality_constraint"
  | "quality_below_minimum"
  /** Routing of a named model: lower, unknown or unmeasured quality, or no known saving. */
  | "quality_guard";

export interface ScoreComponents {
  [name: string]: number | null;
}

export interface CandidateEvaluation {
  modelId: string;
  providerId?: string;
  eligible: boolean;
  rejectionReasons: string[];
  estimatedCostUsd?: number;
  costKnown?: boolean;
  estimatedLatencyMs?: number;
  latencySource?: LatencyEstimate["source"];
  /** See LatencyEstimate.imputedFromMs: the configured estimate before it was raised to the measured median. */
  latencyConfiguredMs?: number;
  /** The prompt-size part of the latency estimate (ms), when the TTFT regression was used. */
  latencyInputTermMs?: number;
  estimatedOutputTokens?: number;
  qualityScore?: number;
  qualitySource?: QualityEstimate["source"];
  /** Quality before the cut-off adjustment, and the cut-off rate used (when adjusted). */
  qualityRawScore?: number;
  truncationRate?: number;
  truncationSampleCount?: number;
  truncationScope?: "category" | "model";
  /** Success rate used for ranking and where it came from (see ModelCandidate.successRateSource). */
  successRate?: number;
  successRateSource?: ModelCandidate["successRateSource"];
  /** Declared relative cost and the proxy cost units for this request (never money). */
  relativeCost?: number;
  costProxyUnits?: number;
  utilityScore?: number;
  rank?: number;
  components?: ScoreComponents;
  predictedCorrectness?: number;
  predictedOutputTokens?: number;
}

// ---- Strategy output and decision ----------------------------------------------------------

export interface RankedCandidate {
  modelId: string;
  utility?: number;
  components?: ScoreComponents;
}

export interface StrategySelection {
  /** Eligible candidates in preference order; [0] is the selection. Used for fallback. */
  ranking: RankedCandidate[];
  reasons: string[];
  /** Name of the strategy that actually produced the ranking (may be a safe fallback). */
  effectiveStrategy: string;
  /** Strategy-level confidence (heuristic). */
  confidence: number;
}

export interface PredictionSummary {
  modelVersion: string;
  predictions: Array<{ modelId: string; predictedCorrectness?: number; predictedOutputTokens?: number; confidence?: number }>;
}

export interface RoutingDecision {
  decisionId: string;
  requestId: string;
  mode: RoutingMode;
  strategy: string;
  requestedModel?: string;
  selectedModel: string;
  selectedProvider: string;
  taskCategory: TaskCategory;
  complexity: ComplexityLevel;
  estimatedCostUsd?: number;
  estimatedLatencyMs?: number;
  qualityScore?: number;
  confidence: number;
  candidateModels: CandidateEvaluation[];
  reasons: string[];
  timestamp: Date;

  // Routy extensions.
  /** Eligible model ids in preference order (selection first). */
  ranking: string[];
  classification: ClassificationResult;
  complexityDetail: ComplexityResult;
  /** Derived, non-sensitive features (counts and booleans only). */
  features: RequestFeatures;
  estimatedInputTokens: number;
  estimatedOutputTokens?: number;
  costKnown: boolean;
  qualitySource?: QualityEstimate["source"];
  prediction?: PredictionSummary;
  decisionLatencyMs: number;
  /** Phase 3: agent task phase (heuristic, not calibrated). */
  taskPhase?: TaskPhaseResult;
  /** Phase 3: what session affinity did (absent for request-level routing). */
  /** How the session's task shaped the analysis (R-52). */
  sessionTask?: SessionTaskAdjustment;
  session?: SessionRoutingOutcome;
  /** Recovering models whose single half-open probe this decision claimed (executing decisions only). */
  probeClaims?: string[];
}
