import type { CandidateEvaluation, StrategySelection } from "../routing.types.js";

/** The model the client named, when routing may serve a cheaper one instead (mode `routed`). */
export interface NamedModelGuard {
  modelId: string;
  /** How much lower than the named model's a served model's estimated quality may be (0 = not at all). */
  maxQualityDrop: number;
  /**
   * Both qualities must be measured (benchmark or live checks). A tier label gives every "large"
   * model the same score, so with labels alone the cheapest large model would replace them all.
   */
  requireMeasured: boolean;
}

/** Estimates are rounded to 3 decimals; this only absorbs floating-point error in the subtraction. */
const EPSILON = 1e-9;

/**
 * Routing of an explicit model R (GW-9): another model S may be served only if its estimated
 * quality is at least R's minus `maxQualityDrop`, and its estimated cost is lower. Anything
 * unknown, about S or about R, fails the guard, and so does a quality that is only a tier label
 * unless `requireMeasured` is off.
 *
 * If the strategy's choice passes, it leads the result, followed by the other models that pass
 * and R. If it doesn't, R leads. Session affinity then only ever chooses among models that pass.
 * The result is empty when R should be served but can't be ranked (down, or too small for the
 * input); the caller then serves R as named. Refused models are marked `quality_guard`.
 */
export function applyQualityGuard(selection: StrategySelection, evaluations: CandidateEvaluation[], guard: NamedModelGuard): StrategySelection {
  const byId = new Map(evaluations.map((e) => [e.modelId, e]));
  const named = byId.get(guard.modelId);
  const measured = (e: CandidateEvaluation) => !guard.requireMeasured || (e.qualitySource !== undefined && e.qualitySource !== "tier_heuristic");
  const passes = (modelId: string): boolean => {
    const s = byId.get(modelId);
    if (!s || !named || s.qualityScore === undefined || named.qualityScore === undefined || s.estimatedCostUsd === undefined || named.estimatedCostUsd === undefined) return false;
    if (!measured(s) || !measured(named)) return false;
    return s.qualityScore >= named.qualityScore - guard.maxQualityDrop - EPSILON && s.estimatedCostUsd < named.estimatedCostUsd;
  };
  const top = selection.ranking[0]!;
  const others = selection.ranking.filter((r) => r.modelId !== guard.modelId);
  const passing = others.filter((r) => passes(r.modelId));
  for (const r of others) {
    const ev = byId.get(r.modelId);
    if (!ev || passing.includes(r)) continue;
    ev.eligible = false;
    ev.rejectionReasons = ["quality_guard"];
  }
  const namedRanked = selection.ranking.find((r) => r.modelId === guard.modelId);
  if (top.modelId === guard.modelId) {
    return { ...selection, ranking: [top, ...passing], reasons: [...selection.reasons, `quality guard: routing chose the named model ${guard.modelId}`] };
  }
  if (passing.includes(top)) {
    const [s, r] = [byId.get(top.modelId)!, named!];
    return {
      ...selection,
      ranking: [...passing, ...(namedRanked ? [namedRanked] : [])],
      reasons: [...selection.reasons, `quality guard: ${top.modelId} may replace ${guard.modelId} (quality ${s.qualityScore} vs ${r.qualityScore}, estimated USD ${s.estimatedCostUsd} vs ${r.estimatedCostUsd})`],
    };
  }
  return {
    ...selection,
    ranking: namedRanked ? [namedRanked, ...passing] : [],
    reasons: [...selection.reasons, `quality guard: ${top.modelId} may not replace ${guard.modelId} (lower, unknown or unmeasured quality, or no known saving); serving ${guard.modelId}`],
  };
}
