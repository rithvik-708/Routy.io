import type { AnalyzedRoutingRequest, ModelCandidate, StrategySelection } from "../routing.types.js";
import { NoEligibleCandidatesError, type RoutingStrategy } from "./routing-strategy.interface.js";

/** Preserves explicit model selection: the requested model if it is eligible, nothing else. */
export class FixedModelStrategy implements RoutingStrategy {
  readonly name = "fixed";
  readonly description = "Use the explicitly requested model (Phase 1 behaviour).";

  async route(request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection> {
    const wanted = request.requestedModel;
    const c = candidates.find((x) => x.modelId === wanted || x.model.aliases.includes(wanted ?? ""));
    if (!c) throw new NoEligibleCandidatesError();
    return { ranking: [{ modelId: c.modelId }], reasons: [`explicitly requested model '${c.modelId}'`], effectiveStrategy: this.name, confidence: 1 };
  }
}
