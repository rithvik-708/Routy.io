import type { AnalyzedRoutingRequest, ModelCandidate, StrategySelection } from "../routing.types.js";
import { NoEligibleCandidatesError, safeOrder, tieBreak, type RoutingStrategy } from "./routing-strategy.interface.js";

/**
 * Lowest estimated cost among eligible candidates (capabilities and quality
 * constraints were applied by the filter). Unknown-cost candidates rank after
 * every known-cost candidate: unknown is never treated as cheap. If no candidate
 * has verified pricing, "cheapest" is undefined and the safe order is used, with
 * that fact recorded as a reason.
 */
export class CheapestEligibleStrategy implements RoutingStrategy {
  readonly name = "cheapest";
  readonly description = "Lowest estimated cost among eligible models; unknown prices rank last.";

  constructor(private readonly safeDefaultModel?: string) {}

  async route(_request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection> {
    if (candidates.length === 0) throw new NoEligibleCandidatesError();
    const known = candidates.filter((c) => c.cost.known).sort(tieBreak);
    const unknown = safeOrder(candidates.filter((c) => !c.cost.known), this.safeDefaultModel);
    const reasons: string[] = [];
    if (known.length === 0) {
      reasons.push("no eligible candidate has verified pricing: cheapest is undefined; used the safe order (safe default, then estimated latency)");
    } else {
      reasons.push(`lowest estimated cost: '${known[0]!.modelId}' at ~$${known[0]!.cost.expectedUsd} (estimate, not a quote)`);
      if (unknown.length) reasons.push(`${unknown.length} candidate(s) with unknown pricing ranked after known-cost candidates`);
    }
    const ranking = [...known, ...unknown].map((c, i) => ({
      modelId: c.modelId,
      components: { estimatedCostUsd: c.cost.expectedUsd ?? null, costKnown: c.cost.known ? 1 : 0, rank: i + 1 },
    }));
    return { ranking, reasons, effectiveStrategy: known.length ? this.name : `${this.name}:safe_order`, confidence: known.length ? 0.7 : 0.2 };
  }
}
