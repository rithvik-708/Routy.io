import type { ModelConfig } from "../../models/model.types.js";
import type { ProviderHealthSnapshot } from "../../providers/health-tracker.js";
import { estimateLatency, hasUsableInputFit, pooledPerInputTokenMs, type HealthLevel } from "../latency/latency-estimator.js";
import { estimateCandidateCost, estimateOutputLength } from "../pricing/candidate-cost-estimator.js";
import type { QualityStore } from "../quality/quality-store.js";
import { applyTruncationAdjustment } from "../quality/truncation-adjustment.js";
import type { RoutingConfig } from "../routing.config.js";
import type { AnalyzedRoutingRequest, Availability, CandidateEvaluation, ModelCandidate, RejectionReason } from "../routing.types.js";
import type { RoutingStatsSnapshot } from "../stats/routing-stats.js";
import { constraintRejections, staticRejections } from "./candidate-filter.js";

export interface CandidateGenerationInput {
  request: AnalyzedRoutingRequest;
  models: ModelConfig[];
  isProviderAvailable: (providerId: string) => boolean;
  modelHealth: (modelId: string) => ProviderHealthSnapshot | undefined;
  providerHealth: (providerId: string) => ProviderHealthSnapshot | undefined;
  stats: RoutingStatsSnapshot;
  quality: QualityStore;
  cfg: RoutingConfig;
  now?: number;
  /**
   * Claim the single half-open probe of a recovering model (the request will execute).
   * Unset for evaluations that execute nothing (explain, shadow): a recovering model is
   * then eligible unless a probe is already in flight.
   */
  claimProbe?: (modelId: string) => boolean;
}

export interface CandidateGenerationResult {
  /** Eligible candidates (hard constraints satisfied). */
  candidates: ModelCandidate[];
  /** One evaluation per configured model, eligible or not, in registry order. */
  evaluations: CandidateEvaluation[];
  notes: string[];
  /** Recovering models whose half-open probe this request claimed (release the ones it does not use). */
  probeClaims: string[];
}

/**
 * Builds a candidate for every model in the registry and records an explicit
 * rejection reason for each excluded one. Hard requirements (enabled, provider
 * configured, capabilities, exclusions, context window, client/admin limits) are
 * applied before any strategy sees the candidates.
 */
export function generateCandidates(input: CandidateGenerationInput): CandidateGenerationResult {
  const { request, cfg, stats } = input;
  const { features, classification, complexity, requirements } = request.analysis;
  const now = input.now ?? Date.now();
  const inputTokens = features.estimatedInputTokens.value;
  // R-52: one quality source per session: quality is estimated for the session's category.
  const qualityCategory = request.analysis.sessionTask?.qualityCategory ?? classification.primaryCategory;
  const notes: string[] = [];

  const evaluations: CandidateEvaluation[] = [];
  const eligible: ModelCandidate[] = [];
  const downButOtherwiseEligible: Array<{ cand: ModelCandidate; ev: CandidateEvaluation }> = [];
  const probeClaims: string[] = [];
  const unreliableButOtherwiseEligible: Array<{ cand: ModelCandidate; ev: CandidateEvaluation }> = [];

  // One latency formula for everyone: the prompt-size fit only when every model that has
  // history also has a fit; otherwise a model with a fit would be compared on prefill cost
  // against models estimated from a flat median TTFT.
  const useInputFit = input.models.every((m) => {
    const u = hasUsableInputFit(stats.models.get(m.id), cfg.stats.minSamples);
    return !u.historical || u.fit;
  });
  // An unobserved model's prompt-size term: the measured models' median slope, else the configured prior.
  const fallbackPerInputTokenMs = pooledPerInputTokenMs(stats, cfg.stats.minSamples) ?? cfg.defaultFallbackPerInputTokenMs;

  for (const model of input.models) {
    const rejections: RejectionReason[] = staticRejections({
      model,
      providerAvailable: input.isProviderAvailable(model.providerId),
      requirements,
      constraints: request.constraints,
      estimatedInputTokens: inputTokens,
    });
    if (rejections.length > 0) {
      evaluations.push({ modelId: model.id, providerId: model.providerId, eligible: false, rejectionReasons: rejections });
      continue;
    }

    const { level: health, excludedAsDown: down, halfOpen } = healthOf(model, input, now);
    let excludedAsDown = down;
    const output = estimateOutputLength({
      modelId: model.id,
      category: classification.primaryCategory,
      complexity: complexity.level,
      maxTokens: request.maxTokens,
      stats,
      minSamples: cfg.stats.minSamples,
      cfg: cfg.outputLength,
      // The session's output prior is evidence about the current model only.
      ...(request.session && request.session.currentModel === model.id
        ? { session: { avgOutputTokens: request.session.avgOutputTokens, samples: request.session.outputSamples, minTurns: cfg.session.outputPriorMinTurns } }
        : {}),
    });
    const cost = estimateCandidateCost(inputTokens, output, model.pricing);
    const latency = estimateLatency({
      modelId: model.id,
      expectedOutputTokens: output.expectedTokens,
      inputTokens,
      useInputFit,
      fallbackPerInputTokenMs,
      stats,
      minSamples: cfg.stats.minSamples,
      health,
      cfg,
    });
    const quality = applyTruncationAdjustment(input.quality.estimate(model.id, qualityCategory), {
      modelId: model.id,
      category: qualityCategory,
      stats,
      minSamples: cfg.stats.minSamples,
      enabled: cfg.quality.truncationAdjustment.enabled,
    });
    const ms = stats.models.get(model.id);
    const successRate = ms && ms.sampleCount >= cfg.stats.minSamples ? ms.successRate : undefined;
    const unreliable = successRate !== undefined && successRate < cfg.health.minSuccessRate;
    const availability: Availability = health === "healthy" ? "available" : health === "degraded" ? "degraded" : "unavailable";
    const relativeCost = cfg.models[model.id]?.relativeCost;
    const costProxy = relativeCost !== undefined ? { relativeCost, units: Math.round(relativeCost * (inputTokens + output.expectedTokens) * 1000) / 1000 } : undefined;

    const cand: ModelCandidate = {
      modelId: model.id,
      providerId: model.providerId,
      capabilities: model.capabilities,
      ...(model.pricing ? { pricing: model.pricing } : {}),
      estimatedInputTokens: inputTokens,
      estimatedOutputTokens: output.expectedTokens,
      ...(cost.expectedUsd !== undefined ? { estimatedCostUsd: cost.expectedUsd } : {}),
      estimatedLatencyMs: latency.expectedMs,
      ...(quality ? { historicalQualityScore: quality.score, quality } : {}),
      availability,
      model,
      output,
      cost,
      latency,
      ...(successRate !== undefined ? { successRate, successRateSource: "observed" as const } : {}),
      ...(costProxy ? { costProxy } : {}),
    };
    const ev: CandidateEvaluation = {
      modelId: model.id,
      providerId: model.providerId,
      eligible: true,
      rejectionReasons: [],
      costKnown: cost.known,
      ...(cost.expectedUsd !== undefined ? { estimatedCostUsd: cost.expectedUsd } : {}),
      estimatedLatencyMs: latency.expectedMs,
      latencySource: latency.source,
      ...(latency.inputTermMs !== undefined ? { latencyInputTermMs: latency.inputTermMs } : {}),
      estimatedOutputTokens: output.expectedTokens,
      ...(quality ? { qualityScore: quality.score, qualitySource: quality.source } : {}),
      ...(quality?.truncation
        ? {
            qualityRawScore: quality.truncation.rawScore,
            truncationRate: quality.truncation.rate,
            truncationSampleCount: quality.truncation.sampleCount,
            truncationScope: quality.truncation.scope,
          }
        : {}),
      ...(costProxy ? { relativeCost: costProxy.relativeCost, costProxyUnits: costProxy.units } : {}),
    };
    if (quality?.truncation && quality.truncation.rate > 0) {
      const t = quality.truncation;
      notes.push(
        `${model.id}: ${Math.round(t.rate * 100)}% of ${t.sampleCount} recent agent turns${t.scope === "category" ? ` (${classification.primaryCategory})` : ""} were cut off at the token limit; quality ${t.rawScore} -> ${quality.score}`,
      );
    }

    const cons = constraintRejections({
      constraints: request.constraints,
      costKnown: cost.known,
      estimatedCostUsd: cost.expectedUsd,
      estimatedLatencyMs: latency.expectedMs,
      qualityScore: quality?.score,
    });
    // Half-open: one request at a time may probe a recovering model; the others keep excluding it.
    if (cons.length === 0 && halfOpen && !excludedAsDown && input.claimProbe) {
      if (input.claimProbe(model.id)) {
        probeClaims.push(model.id);
        notes.push(`${model.id}: recovering after being marked down; this request is its single half-open probe`);
      } else {
        excludedAsDown = true;
      }
    }
    if (cons.length > 0) {
      ev.eligible = false;
      ev.rejectionReasons = cons;
    } else if (excludedAsDown) {
      ev.eligible = false;
      ev.rejectionReasons = ["model_down"];
      downButOtherwiseEligible.push({ cand, ev });
    } else if (unreliable) {
      ev.eligible = false;
      ev.rejectionReasons = ["low_success_rate"];
      unreliableButOtherwiseEligible.push({ cand, ev });
      notes.push(`${model.id}: recent success rate ${Math.round(successRate! * 100)}% is below ${Math.round(cfg.health.minSuccessRate * 100)}%: excluded while a reliable model is eligible`);
    } else {
      eligible.push(cand);
    }
    evaluations.push(ev);
  }

  // A model under the success-rate floor still beats no model at all.
  if (eligible.length === 0 && unreliableButOtherwiseEligible.length > 0) {
    for (const { cand, ev } of unreliableButOtherwiseEligible) {
      ev.eligible = true;
      ev.rejectionReasons = [];
      eligible.push(cand);
    }
    notes.push("every otherwise-eligible model is below the success-rate floor; kept them, ranked by reliability");
  }

  // Never let health exclusions alone empty the candidate set: keep down models with a penalty.
  if (eligible.length === 0 && downButOtherwiseEligible.length > 0) {
    for (const { cand, ev } of downButOtherwiseEligible) {
      cand.keptDespiteDown = true;
      ev.eligible = true;
      ev.rejectionReasons = [];
      eligible.push(cand);
    }
    notes.push("all otherwise-eligible models are marked down; kept them with a health penalty instead of failing");
  }
  imputeUnobservedLatency(eligible, evaluations, notes);
  imputeSuccessRates(eligible, evaluations, notes, stats, cfg.stats.minSamples);
  return { candidates: eligible, evaluations, notes, probeClaims };
}

/**
 * R-39: a model without history is estimated from a configured guess, the others from real
 * turns of this workload. Compared as is, the guess wins whenever it is optimistic, routing
 * drifts to the least-observed model, and the model used most is penalised for being
 * measured. So, among the eligible candidates only, an unobserved model's estimate is raised
 * to at least the median estimate of the measured ones: unknown latency is never ranked
 * faster than the typical measured model (as unknown quality is imputed as the minimum and
 * unknown cost is never treated as cheap). Constraint checks (max latency) already used the
 * model's own estimate; this changes ranking only.
 *
 * The median is taken before health penalties and the raised model's own penalty is applied
 * to it: latency is the only place health enters the ranking, so raising a degraded model
 * to the same figure as a healthy one would erase its penalty.
 */
function imputeUnobservedLatency(eligible: ModelCandidate[], evaluations: CandidateEvaluation[], notes: string[]): void {
  const unpenalised = (c: ModelCandidate) => c.latency.expectedMs / (c.latency.healthPenaltyFactor || 1);
  const measured = eligible.filter((c) => c.latency.source !== "config_fallback").map(unpenalised);
  if (measured.length === 0 || measured.length === eligible.length) return;
  measured.sort((a, b) => a - b);
  const m = Math.floor(measured.length / 2);
  const reference = measured.length % 2 ? measured[m]! : (measured[m - 1]! + measured[m]!) / 2;
  const raised: string[] = [];
  for (const c of eligible) {
    if (c.latency.source !== "config_fallback") continue;
    const target = Math.round(reference * (c.latency.healthPenaltyFactor || 1));
    if (c.latency.expectedMs >= target) continue;
    const configuredMs = c.latency.expectedMs;
    c.latency = { ...c.latency, expectedMs: target, imputedFromMs: configuredMs };
    c.estimatedLatencyMs = target;
    const ev = evaluations.find((e) => e.modelId === c.modelId);
    if (ev) {
      ev.estimatedLatencyMs = target;
      ev.latencyConfiguredMs = configuredMs;
    }
    raised.push(`${c.modelId} ${configuredMs} -> ${target} ms`);
  }
  if (raised.length > 0) {
    notes.push(
      `latency without history raised to the measured models' median (${Math.round(reference)} ms before health penalties, times the model's own) for ranking: ${raised.join(", ")}`,
    );
  }
}

/**
 * R-49: a model with fewer than minSamples recent calls had no success rate, and the
 * strategies read a missing rate as 1.0 (balanced: quality x 1 and no reliability penalty;
 * quality_first: quality x 1; cheapest: cost per success at 100%). So the least-observed model
 * won near-ties against measured ones, and anchors drifted from run to run as statistics
 * filled in: the success-rate counterpart of R-39 (latency).
 *
 * Among the eligible candidates only, the reference rate is the LOWEST observed rate of the
 * candidates with at least minSamples calls (as unknown quality is imputed as the minimum
 * and unknown latency is raised to the measured median). A pooled mean is not used: it lets
 * an unobserved model beat a measured model whose rate is below the mean on reliability
 * alone, which is exactly the case R-49 reports. Then:
 *   - no calls:                      the reference rate (imputed);
 *   - n < minSamples calls (rate r):  (r x n + reference x (minSamples - n)) / minSamples
 *                                     (shrunk), which reaches the observed rate exactly at
 *                                     minSamples, so there is no jump when the model gets there.
 * No candidate with enough history: nothing to impute from; rates stay undefined for every
 * candidate (all equal, as before). The success-rate floor (health.minSuccessRate) still
 * applies to observed rates only. Ranking only.
 */
function imputeSuccessRates(
  eligible: ModelCandidate[],
  evaluations: CandidateEvaluation[],
  notes: string[],
  stats: RoutingStatsSnapshot,
  minSamples: number,
): void {
  const observed = eligible.flatMap((c) => (c.successRateSource === "observed" && c.successRate !== undefined ? [c.successRate] : []));
  const evOf = (id: string) => evaluations.find((e) => e.modelId === id);
  for (const c of eligible) {
    if (c.successRateSource !== "observed") continue;
    const ev = evOf(c.modelId);
    if (ev) Object.assign(ev, { successRate: c.successRate, successRateSource: "observed" });
  }
  if (observed.length === 0 || observed.length === eligible.length) return;
  const reference = Math.min(...observed);
  const changed: string[] = [];
  for (const c of eligible) {
    if (c.successRateSource === "observed") continue;
    const s = stats.models.get(c.modelId);
    const n = s && s.successRate !== undefined ? Math.min(s.sampleCount, minSamples) : 0;
    const rate = n > 0 ? (s!.successRate! * n + reference * (minSamples - n)) / minSamples : reference;
    // Not rounded: rounding up would rank the imputed model above the measured one it equals.
    c.successRate = rate;
    c.successRateSource = n > 0 ? "shrunk" : "imputed";
    const ev = evOf(c.modelId);
    if (ev) Object.assign(ev, { successRate: c.successRate, successRateSource: c.successRateSource });
    const shown = Math.round(rate * 1e4) / 1e4;
    changed.push(n > 0 ? `${c.modelId} ${n} call(s) -> ${shown}` : `${c.modelId} no calls -> ${shown}`);
  }
  notes.push(
    `success rate with fewer than ${minSamples} recent calls taken toward the lowest measured eligible rate (${Math.round(reference * 1e4) / 1e4}), not 100%: ${changed.join(", ")}`,
  );
}

/** Cooldown after the model's latest trip: doubles with each failed probe, up to maxCooldownMs. */
export function cooldownFor(trips: number, cfg: RoutingConfig["health"]): number {
  const n = Math.max(0, trips - 1);
  return Math.min(cfg.maxCooldownMs, cfg.cooldownMs * 2 ** Math.min(n, 20));
}

function healthOf(model: ModelConfig, input: CandidateGenerationInput, now: number): { level: HealthLevel; excludedAsDown: boolean; halfOpen: boolean } {
  const m = input.modelHealth(model.id);
  if (m?.status === "down") {
    const last = m.lastFailureAt ? Date.parse(m.lastFailureAt) : now;
    if (now - last < cooldownFor(m.trips, input.cfg.health)) return { level: "down", excludedAsDown: true, halfOpen: false };
    // After the cooldown the model is half-open: one probe request at a time, with a penalty.
    return { level: "degraded", excludedAsDown: m.probeInFlight, halfOpen: true };
  }
  if (m?.status === "degraded") return { level: "degraded", excludedAsDown: false, halfOpen: false };
  const p = input.providerHealth(model.providerId);
  // Provider-wide health is only a penalty: one model's failures must not exclude its siblings.
  if (p?.status === "down" || p?.status === "degraded") return { level: "degraded", excludedAsDown: false, halfOpen: false };
  return { level: "healthy", excludedAsDown: false, halfOpen: false };
}
