import type { AnalyzedRoutingRequest, ModelCandidate, RankedCandidate, StrategySelection } from "../routing.types.js";

/**
 * A routing strategy ranks ELIGIBLE candidates (hard constraints were already
 * applied). It never calls providers; its job ends with a ranking. The routing
 * engine turns the ranking into a RoutingDecision.
 */
export interface RoutingStrategy {
  readonly name: string;
  readonly description: string;
  route(request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection>;
}

/**
 * A strategy has no data to rank the eligible candidates by its own criterion and must
 * not pretend otherwise (e.g. cheapest when no candidate has a price or a declared
 * relative cost). Surfaces as 400 strategy_unavailable; never as a silent default.
 */
export class StrategyCannotRankError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = "StrategyCannotRankError";
  }
}

export class NoEligibleCandidatesError extends Error {
  constructor() {
    super("no eligible candidates");
    this.name = "NoEligibleCandidatesError";
  }
}

/**
 * Deterministic tie-break: known cost (ascending, unknown last), then estimated
 * latency, then model id. Used by every strategy so equal scores never depend on
 * registry order.
 */
export function tieBreak(a: ModelCandidate, b: ModelCandidate): number {
  const ca = a.cost.known ? a.cost.expectedUsd! : Number.POSITIVE_INFINITY;
  const cb = b.cost.known ? b.cost.expectedUsd! : Number.POSITIVE_INFINITY;
  if (ca !== cb) return ca < cb ? -1 : 1;
  if (a.latency.expectedMs !== b.latency.expectedMs) return a.latency.expectedMs - b.latency.expectedMs;
  return a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0;
}

/**
 * The documented safe ordering used when a strategy has no data to decide on:
 * the configured safe default model first (if eligible), then the lowest
 * estimated latency, then model id.
 */
export function safeOrder(candidates: ModelCandidate[], safeDefaultModel: string | undefined): ModelCandidate[] {
  return [...candidates].sort((a, b) => {
    if (a.modelId === safeDefaultModel) return -1;
    if (b.modelId === safeDefaultModel) return 1;
    if (a.latency.expectedMs !== b.latency.expectedMs) return a.latency.expectedMs - b.latency.expectedMs;
    return a.modelId < b.modelId ? -1 : 1;
  });
}

export const toRanked = (c: ModelCandidate, extra: Partial<RankedCandidate> = {}): RankedCandidate => ({ modelId: c.modelId, ...extra });
