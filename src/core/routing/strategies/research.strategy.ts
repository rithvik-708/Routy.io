import type { RoutingPredictor } from "../prediction/prediction.types.js";
import type { AnalyzedRoutingRequest, ModelCandidate, StrategySelection } from "../routing.types.js";
import { NoEligibleCandidatesError, tieBreak, type RoutingStrategy } from "./routing-strategy.interface.js";

/**
 * Ranks by the research predictor's predicted correctness, minus a cost term when
 * prices are known. Candidates without a prediction rank last. If the predictor
 * fails or returns nothing usable, falls back to the given strategy and says so.
 * Only registered when a predictor is configured.
 */
export class ResearchStrategy implements RoutingStrategy {
  readonly name = "research";
  readonly description = "Learned predictor (predicted correctness); falls back to balanced if unavailable.";

  constructor(
    private readonly predictor: RoutingPredictor,
    private readonly fallback: RoutingStrategy,
    private readonly costWeight: number,
  ) {}

  async route(request: AnalyzedRoutingRequest, candidates: ModelCandidate[]): Promise<StrategySelection & { predictions?: Awaited<ReturnType<RoutingPredictor["predict"]>> }> {
    if (candidates.length === 0) throw new NoEligibleCandidatesError();
    let predictions;
    try {
      predictions = await this.predictor.predict(request, candidates);
    } catch (err) {
      const fb = await this.fallback.route(request, candidates);
      return { ...fb, effectiveStrategy: `${this.name}->${fb.effectiveStrategy}`, reasons: [`predictor unavailable (${(err as Error).message}); fell back to ${this.fallback.name}`, ...fb.reasons] };
    }
    const byId = new Map(predictions.filter((p) => p.predictedCorrectness !== undefined).map((p) => [p.modelId, p]));
    if (byId.size === 0) {
      const fb = await this.fallback.route(request, candidates);
      return { ...fb, predictions, effectiveStrategy: `${this.name}->${fb.effectiveStrategy}`, reasons: ["predictor returned no usable predictions; fell back", ...fb.reasons] };
    }
    const known = candidates.filter((c) => c.cost.known).map((c) => c.cost.expectedUsd!);
    const lo = known.length ? Math.min(...known) : 0;
    const hi = known.length ? Math.max(...known) : 0;
    const scored = candidates.map((c) => {
      const p = byId.get(c.modelId);
      const costNorm = c.cost.known && hi > lo ? (c.cost.expectedUsd! - lo) / (hi - lo) : 0;
      const utility = p ? p.predictedCorrectness! - this.costWeight * costNorm : Number.NEGATIVE_INFINITY;
      return { c, p, utility };
    });
    scored.sort((a, b) => (b.utility === a.utility ? tieBreak(a.c, b.c) : b.utility - a.utility));
    return {
      ranking: scored.map((s) => ({
        modelId: s.c.modelId,
        ...(Number.isFinite(s.utility) ? { utility: Math.round(s.utility * 1e6) / 1e6 } : {}),
        components: { predictedCorrectness: s.p?.predictedCorrectness ?? null },
      })),
      reasons: [`ranked by predicted correctness from ${predictions[0]?.modelVersion ?? "predictor"}`],
      effectiveStrategy: this.name,
      confidence: 0.5,
      predictions,
    };
  }
}
