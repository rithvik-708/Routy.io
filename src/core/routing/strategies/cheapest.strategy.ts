import type { AnalyzedRoutingRequest, ModelCandidate, StrategySelection } from "../routing.types.js";
import { NoEligibleCandidatesError, StrategyCannotRankError, tieBreak, type RoutingStrategy } from "./routing-strategy.interface.js";

/**
 * Lowest cost among eligible candidates (capabilities and constraints were applied by
 * the filter), by the best cost basis the eligible set offers:
 *
 *   1. verified pricing: the estimated cost in USD. Candidates without a price rank after
 *      every priced one: unknown is never treated as cheap.
 *   2. otherwise, the operator-declared relative cost (routing config
 *      `models.<id>.relativeCost`) times the request's estimated tokens. A declared proxy,
 *      reported as such and never as money. Candidates without one rank last.
 *   3. otherwise there is nothing to rank by: the request is refused (400
 *      strategy_unavailable) instead of quietly serving the safe default model under the
 *      "cheapest" label.
 */
export class CheapestEligibleStrategy implements RoutingStrategy {
  readonly name = "cheapest";
  readonly description = "Lowest estimated cost among eligible models (verified prices, else declared relative cost); refuses when neither exists.";

  async route(_request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection> {
    if (candidates.length === 0) throw new NoEligibleCandidatesError();
    const priced = candidates.filter((c) => c.cost.known).sort(tieBreak);
    if (priced.length > 0) {
      const rest = candidates.filter((c) => !c.cost.known).sort(byProxy);
      const reasons = [`lowest estimated cost: '${priced[0]!.modelId}' at ~$${priced[0]!.cost.expectedUsd} (estimate, not a quote)`];
      if (rest.length) reasons.push(`${rest.length} candidate(s) with unknown pricing ranked after priced candidates`);
      return { ranking: [...priced, ...rest].map(rank), reasons, effectiveStrategy: this.name, confidence: 0.7 };
    }

    const proxied = candidates.filter((c) => c.costProxy).sort(byProxy);
    if (proxied.length > 0) {
      const rest = candidates.filter((c) => !c.costProxy).sort(tieBreak);
      const top = proxied[0]!;
      const reasons = [
        "no eligible candidate has verified pricing: ranked by the operator-declared relative cost (a proxy, not a price)",
        `lowest relative cost: '${top.modelId}' (relativeCost ${top.costProxy!.relativeCost}, ${top.costProxy!.units} units for this request)`,
      ];
      if (rest.length) reasons.push(`${rest.length} candidate(s) without a price or declared relative cost ranked last`);
      return { ranking: [...proxied, ...rest].map(rank), reasons, effectiveStrategy: `${this.name}:relative_cost`, confidence: 0.4 };
    }

    throw new StrategyCannotRankError(
      `none of the ${candidates.length} eligible model(s) (${candidates.map((c) => c.modelId).join(", ")}) has verified pricing or a declared relativeCost in the routing configuration.`,
    );
  }
}

/** Declared relative-cost units ascending (candidates without one last), then the usual tie-break. */
function byProxy(a: ModelCandidate, b: ModelCandidate): number {
  const pa = a.costProxy?.units ?? Number.POSITIVE_INFINITY;
  const pb = b.costProxy?.units ?? Number.POSITIVE_INFINITY;
  return pa !== pb ? (pa < pb ? -1 : 1) : tieBreak(a, b);
}

const rank = (c: ModelCandidate, i: number) => ({
  modelId: c.modelId,
  components: {
    estimatedCostUsd: c.cost.expectedUsd ?? null,
    costKnown: c.cost.known ? 1 : 0,
    relativeCost: c.costProxy?.relativeCost ?? null,
    costProxyUnits: c.costProxy?.units ?? null,
    rank: i + 1,
  },
});
