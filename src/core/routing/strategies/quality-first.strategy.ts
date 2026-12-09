import type { AnalyzedRoutingRequest, ModelCandidate, StrategySelection } from "../routing.types.js";
import { NoEligibleCandidatesError, safeOrder, tieBreak, type RoutingStrategy } from "./routing-strategy.interface.js";

/**
 * Highest available quality score, scaled by the model's recent success rate (a failed
 * reply has no quality). Quality comes from benchmark dev results when enough samples
 * exist, otherwise from configured tiers, which are a provisional heuristic and are
 * reported as such. Candidates without any quality data rank last; if none has data, the
 * safe order is used.
 */
export class QualityFirstStrategy implements RoutingStrategy {
  readonly name = "quality_first";
  readonly description = "Highest quality score (benchmark dev data, else provisional tier).";

  constructor(private readonly safeDefaultModel?: string) {}

  async route(_request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection> {
    if (candidates.length === 0) throw new NoEligibleCandidatesError();
    const withQ = candidates.filter((c) => c.quality).sort((a, b) => effectiveQuality(b) - effectiveQuality(a) || tieBreak(a, b));
    const without = safeOrder(candidates.filter((c) => !c.quality), this.safeDefaultModel);
    const reasons: string[] = [];
    if (withQ.length === 0) {
      reasons.push("no eligible candidate has quality data: used the safe order (safe default, then estimated latency)");
    } else {
      const top = withQ[0]!;
      reasons.push(`highest quality score ${top.quality!.score} (${top.quality!.source}${top.quality!.source === "tier_heuristic" ? ", provisional, not measured" : `, n=${top.quality!.sampleCount}`})`);
      if (withQ.some((c) => c.successRate !== undefined && c.successRate < 1)) reasons.push("quality scaled by each model's recent success rate");
    }
    const ranking = [...withQ, ...without].map((c) => ({
      modelId: c.modelId,
      components: { quality: c.quality?.score ?? null, successRate: c.successRate ?? null, effectiveQuality: c.quality ? round6(effectiveQuality(c)) : null },
    }));
    const onlyTiers = withQ.every((c) => c.quality!.source === "tier_heuristic");
    return {
      ranking,
      reasons,
      effectiveStrategy: withQ.length ? this.name : `${this.name}:safe_order`,
      confidence: withQ.length === 0 ? 0.2 : onlyTiers ? 0.3 : 0.6,
    };
  }
}

const effectiveQuality = (c: ModelCandidate) => c.quality!.score * (c.successRate ?? 1);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
