import type { TaskPhaseResult } from "../lifecycle/task-phase-classifier.js";
import type { PredictionResult } from "../prediction/prediction.types.js";
import type { SessionRoutingOutcome } from "../session/session-affinity.js";
import type {
  AnalyzedRoutingRequest,
  CandidateEvaluation,
  ModelCandidate,
  RoutingDecision,
  RoutingMode,
  StrategySelection,
} from "../routing.types.js";

export const MAX_CANDIDATES_RECORDED = 64;
export const MAX_REASONS = 24;
export const MAX_REASON_CHARS = 300;

export const clipReasons = (reasons: string[]) =>
  reasons.slice(0, MAX_REASONS).map((r) => (r.length > MAX_REASON_CHARS ? `${r.slice(0, MAX_REASON_CHARS)}…` : r));

/** Assemble the structured, persistable decision. Contains derived metadata only, never message text. */
export function buildDecision(opts: {
  decisionId: string;
  request: AnalyzedRoutingRequest;
  mode: RoutingMode;
  requestedStrategy: string;
  evaluations: CandidateEvaluation[];
  candidates: ModelCandidate[];
  selection: StrategySelection;
  notes: string[];
  predictions?: PredictionResult[] | undefined;
  decisionLatencyMs: number;
  taskPhase?: TaskPhaseResult;
  session?: SessionRoutingOutcome;
}): RoutingDecision {
  const { request, selection } = opts;
  const { classification, complexity, features } = request.analysis;
  const selectedId = selection.ranking[0]!.modelId;
  const selected = opts.candidates.find((c) => c.modelId === selectedId)!;
  const rankIndex = new Map(selection.ranking.map((r, i) => [r.modelId, { ...r, rank: i + 1 }]));
  const preds = new Map((opts.predictions ?? []).map((p) => [p.modelId, p]));

  const candidateModels = opts.evaluations.slice(0, MAX_CANDIDATES_RECORDED).map((ev): CandidateEvaluation => {
    const r = rankIndex.get(ev.modelId);
    const p = preds.get(ev.modelId);
    return {
      ...ev,
      ...(r ? { rank: r.rank } : {}),
      ...(r?.utility !== undefined ? { utilityScore: r.utility } : {}),
      ...(r?.components ? { components: r.components } : {}),
      ...(p?.predictedCorrectness !== undefined ? { predictedCorrectness: p.predictedCorrectness } : {}),
      ...(p?.predictedOutputTokens !== undefined ? { predictedOutputTokens: p.predictedOutputTokens } : {}),
    };
  });

  const strategyLabel =
    selection.effectiveStrategy === opts.requestedStrategy ? opts.requestedStrategy : `${opts.requestedStrategy} (effective: ${selection.effectiveStrategy})`;
  const reasons = clipReasons([
    `task ${classification.primaryCategory} (heuristic confidence ${classification.confidence}), complexity ${complexity.level} (score ${complexity.score})`,
    ...sessionTaskReasons(request.analysis.sessionTask),
    ...selection.reasons,
    ...opts.notes,
  ]);

  const predictions = opts.predictions?.length
    ? {
        modelVersion: opts.predictions[0]!.modelVersion,
        predictions: opts.predictions.map((p) => ({
          modelId: p.modelId,
          ...(p.predictedCorrectness !== undefined ? { predictedCorrectness: p.predictedCorrectness } : {}),
          ...(p.predictedOutputTokens !== undefined ? { predictedOutputTokens: p.predictedOutputTokens } : {}),
          ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
        })),
      }
    : undefined;

  return {
    decisionId: opts.decisionId,
    requestId: request.requestId,
    mode: opts.mode,
    strategy: strategyLabel,
    ...(request.requestedModel !== undefined ? { requestedModel: request.requestedModel } : {}),
    selectedModel: selected.modelId,
    selectedProvider: selected.providerId,
    taskCategory: classification.primaryCategory,
    complexity: complexity.level,
    ...(selected.cost.expectedUsd !== undefined ? { estimatedCostUsd: selected.cost.expectedUsd } : {}),
    estimatedLatencyMs: selected.latency.expectedMs,
    ...(selected.quality ? { qualityScore: selected.quality.score, qualitySource: selected.quality.source } : {}),
    confidence: selection.confidence,
    candidateModels,
    reasons,
    timestamp: new Date(),
    ranking: selection.ranking.map((r) => r.modelId),
    classification,
    complexityDetail: complexity,
    features,
    estimatedInputTokens: features.estimatedInputTokens.value,
    ...(selected.output ? { estimatedOutputTokens: selected.output.expectedTokens } : {}),
    costKnown: selected.cost.known,
    ...(predictions ? { prediction: predictions } : {}),
    decisionLatencyMs: opts.decisionLatencyMs,
    ...(opts.taskPhase ? { taskPhase: opts.taskPhase } : {}),
    ...(opts.session ? { session: opts.session } : {}),
    ...(request.analysis.sessionTask ? { sessionTask: request.analysis.sessionTask } : {}),
  };
}

function sessionTaskReasons(t: AnalyzedRoutingRequest["analysis"]["sessionTask"]): string[] {
  if (!t) return [];
  const out: string[] = [];
  if (t.compactionDetected) out.push("session: context compaction detected (input below half the recent peak after a summarization turn)");
  if (t.keptCategoryFrom) out.push(`session: kept the task's category ${t.qualityCategory} after the compaction (this request alone: ${t.keptCategoryFrom})`);
  if (t.keptComplexityFrom) out.push(`session: kept the task's peak complexity (this request alone: ${t.keptComplexityFrom.level}, ${t.keptComplexityFrom.score})`);
  return out;
}
