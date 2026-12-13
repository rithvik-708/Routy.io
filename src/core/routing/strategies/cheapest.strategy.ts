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
 *
 * Reliability: costs are compared per successful reply, i.e. divided by the model's recent
 * success rate (a call that fails is paid again elsewhere), so a cheap model that keeps
 * failing is not the cheapest.
 */
export class CheapestEligibleStrategy implements RoutingStrategy {
  readonly name = "cheapest";
  readonly description = "Lowest estimated cost among eligible models (verified prices, else declared relative cost); refuses when neither exists.";

  async route(_request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection> {
    if (candidates.length === 0) throw new NoEligibleCandidatesError();
    const priced = candidates.filter((c) => c.cost.known).sort(byCost);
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

/** Divide a cost by the success rate: the expected cost of one successful reply. */
const perSuccess = (cost: number, c: ModelCandidate) => cost / Math.max(c.successRate ?? 1, 0.05);

/** Estimated USD per successful reply ascending, then the usual tie-break. */
function byCost(a: ModelCandidate, b: ModelCandidate): number {
  const ca = perSuccess(a.cost.expectedUsd!, a);
  const cb = perSuccess(b.cost.expectedUsd!, b);
  return ca !== cb ? (ca < cb ? -1 : 1) : tieBreak(a, b);
}

/** Declared relative-cost units per successful reply ascending (candidates without one last), then the usual tie-break. */
function byProxy(a: ModelCandidate, b: ModelCandidate): number {
  const pa = a.costProxy ? perSuccess(a.costProxy.units, a) : Number.POSITIVE_INFINITY;
  const pb = b.costProxy ? perSuccess(b.costProxy.units, b) : Number.POSITIVE_INFINITY;
  return pa !== pb ? (pa < pb ? -1 : 1) : tieBreak(a, b);
}

const rank = (c: ModelCandidate, i: number) => ({
  modelId: c.modelId,
  components: {
    estimatedCostUsd: c.cost.expectedUsd ?? null,
    costKnown: c.cost.known ? 1 : 0,
    relativeCost: c.costProxy?.relativeCost ?? null,
    costProxyUnits: c.costProxy?.units ?? null,
    successRate: c.successRate ?? null,
    rank: i + 1,
  },
});
