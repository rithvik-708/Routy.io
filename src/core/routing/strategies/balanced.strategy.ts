import type { RoutingConfig } from "../routing.config.js";
import type { AnalyzedRoutingRequest, ModelCandidate, ScoreComponents, StrategySelection } from "../routing.types.js";
import { NoEligibleCandidatesError, safeOrder, tieBreak, type RoutingStrategy } from "./routing-strategy.interface.js";

/**
 * Balanced utility over eligible candidates (hard constraints already applied):
 *
 *   utility = wq * complexityMult[level] * quality * successRate
 *           - wc * normCost
 *           - wl * normLatency
 *           - wr * (1 - successRate)
 *           + preferredProviderBonus
 *
 * - quality is on [0,1] already (pass rate / tier prior), so it is used as is.
 * - cost and latency are min-max normalised over the eligible set.
 * - cost basis, the best the eligible set offers (as for the cheapest strategy):
 *   1. verified pricing: estimated USD;
 *   2. otherwise the operator-declared relative cost (routing config
 *      `models.<id>.relativeCost`) times the request's estimated tokens: a proxy, never
 *      reported as money (R-44);
 *   3. otherwise the cost term is dropped for everyone, and that is recorded.
 *   On either basis, a candidate without a value gets the neutral midpoint plus a
 *   configured penalty (prefers known costs when other factors are comparable).
 * - unknown quality: imputed as the minimum quality among candidates that have one
 *   (conservative, never a maximum). If no candidate has quality data the safe
 *   order is used instead.
 * - reliability: the quality term is scaled by the recent success rate (a reply that
 *   fails is worth nothing however good the model is), and a small additive term breaks
 *   ties between otherwise equal candidates. Unknown success rate: neither applies
 *   (recorded as null).
 * Every component is returned for telemetry.
 */
export class BalancedStrategy implements RoutingStrategy {
  readonly name = "balanced";
  readonly description = "Utility balancing quality (scaled by complexity), estimated cost, estimated latency and reliability.";

  constructor(
    private readonly cfg: RoutingConfig["balanced"],
    private readonly unknownCostPenalty: number,
    private readonly safeDefaultModel?: string,
  ) {}

  async route(request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection> {
    if (candidates.length === 0) throw new NoEligibleCandidatesError();
    const reasons: string[] = [];
    const knownQ = candidates.flatMap((c) => (c.quality ? [c.quality.score] : []));
    if (knownQ.length === 0) {
      const ordered = safeOrder(candidates, this.safeDefaultModel);
      return {
        ranking: ordered.map((c) => ({ modelId: c.modelId })),
        reasons: ["no eligible candidate has quality data: used the safe order (safe default, then estimated latency)"],
        effectiveStrategy: `${this.name}:safe_order`,
        confidence: 0.2,
      };
    }
    const minQ = Math.min(...knownQ);
    const level = request.analysis.complexity.level;
    // Phase 3 hook: per-task-phase quality multiplier (ships neutral at 1.0).
    const phaseMult = request.analysis.phase?.qualityMultiplier ?? 1;
    const qMult = this.cfg.complexityQualityMultiplier[level] * phaseMult;

    const basis = costBasis(candidates);
    const known = candidates.flatMap((c) => {
      const v = basis.valueOf(c);
      return v === undefined ? [] : [v];
    });
    const costMin = known.length ? Math.min(...known) : 0;
    const costMax = known.length ? Math.max(...known) : 0;
    const lats = candidates.map((c) => c.latency.expectedMs);
    const latMin = Math.min(...lats);
    const latMax = Math.max(...lats);
    const norm = (v: number, lo: number, hi: number) => (hi > lo ? (v - lo) / (hi - lo) : 0);
    const preferred = new Set(request.constraints.preferredProviderIds ?? []);

    if (known.length === 0) {
      reasons.push("no eligible candidate has verified pricing or a declared relative cost: cost term dropped for all candidates");
    } else {
      if (basis.kind === "relative_cost") {
        reasons.push("no eligible candidate has verified pricing: cost term uses the operator-declared relative cost (a proxy, not a price)");
      }
      if (known.length < candidates.length) reasons.push(`unknown-cost candidates get a neutral cost term plus a ${this.unknownCostPenalty} penalty`);
    }
    reasons.push(`complexity '${level}' scales the quality weight by ${this.cfg.complexityQualityMultiplier[level]}`);
    if (phaseMult !== 1) reasons.push(`task phase '${request.analysis.phase?.phase}' scales the quality weight by ${phaseMult}`);

    const scored = candidates.map((c) => {
      const quality = c.quality?.score ?? minQ;
      const components: ScoreComponents = {
        quality: c.quality?.score ?? null,
        qualityImputed: c.quality ? 0 : minQ,
        qualityTerm: this.cfg.qualityWeight * qMult * quality * (c.successRate ?? 1),
        costNorm: null,
        costTerm: 0,
        unknownCostPenalty: 0,
        latencyNorm: norm(c.latency.expectedMs, latMin, latMax),
        latencyTerm: 0,
        successRate: c.successRate ?? null,
        reliabilityTerm: 0,
        preferredProviderBonus: preferred.has(c.providerId) ? this.cfg.preferredProviderBonus : 0,
      };
      if (known.length > 0) {
        const value = basis.valueOf(c);
        if (value !== undefined) {
          components.costNorm = norm(value, costMin, costMax);
          components.costTerm = this.cfg.costWeight * components.costNorm;
        } else {
          components.costTerm = this.cfg.costWeight * 0.5;
          components.unknownCostPenalty = this.unknownCostPenalty;
        }
      }
      components.latencyTerm = this.cfg.latencyWeight * (components.latencyNorm as number);
      if (c.successRate !== undefined) components.reliabilityTerm = this.cfg.reliabilityWeight * (1 - c.successRate);
      if (c.keptDespiteDown) components.reliabilityTerm = (components.reliabilityTerm as number) + this.cfg.reliabilityWeight;
      const utility =
        (components.qualityTerm as number) -
        (components.costTerm as number) -
        (components.unknownCostPenalty as number) -
        (components.latencyTerm as number) -
        (components.reliabilityTerm as number) +
        (components.preferredProviderBonus as number);
      return { c, utility: round6(utility), components };
    });
    scored.sort((a, b) => b.utility - a.utility || tieBreak(a.c, b.c));

    const top = scored[0]!;
    const second = scored[1];
    if (candidates.some((c) => !c.quality)) reasons.push(`quality unknown for some candidates: imputed the minimum known score ${minQ}`);
    const tiersOnly = candidates.every((c) => !c.quality || c.quality.source === "tier_heuristic");
    if (tiersOnly) reasons.push("quality scores are provisional tier heuristics, not measured correctness");
    reasons.push(`selected '${top.c.modelId}' with utility ${top.utility}${second ? ` (next: '${second.c.modelId}' ${second.utility})` : ""}`);

    const margin = second ? Math.min(1, Math.abs(top.utility - second.utility) / 0.5) : 1;
    const confidence = Math.round((tiersOnly ? 0.15 + 0.25 * margin : 0.3 + 0.5 * margin) * 1000) / 1000;
    return {
      ranking: scored.map((s) => ({ modelId: s.c.modelId, utility: s.utility, components: s.components })),
      reasons,
      effectiveStrategy: this.name,
      confidence,
    };
  }
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * What the cost term compares: verified USD when any candidate has a price; else the
 * declared relative-cost units when any candidate has one; else nothing (term dropped).
 * Never mixed: USD and proxy units are not comparable.
 */
function costBasis(candidates: ModelCandidate[]): { kind: "usd" | "relative_cost" | "none"; valueOf: (c: ModelCandidate) => number | undefined } {
  if (candidates.some((c) => c.cost.known)) return { kind: "usd", valueOf: (c) => (c.cost.known ? c.cost.expectedUsd! : undefined) };
  if (candidates.some((c) => c.costProxy)) return { kind: "relative_cost", valueOf: (c) => c.costProxy?.units };
  return { kind: "none", valueOf: () => undefined };
}
