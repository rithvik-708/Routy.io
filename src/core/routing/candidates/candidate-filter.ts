import { missingCapabilities, type CapabilityRequirements } from "../../models/capabilities.js";
import type { ModelConfig } from "../../models/model.types.js";
import type { RejectionReason, RoutingConstraints } from "../routing.types.js";

/**
 * Hard, estimate-independent eligibility checks. A model failing any of these is
 * never selected, regardless of cost or score.
 */
export function staticRejections(opts: {
  model: ModelConfig;
  providerAvailable: boolean;
  requirements: CapabilityRequirements;
  constraints: RoutingConstraints;
  estimatedInputTokens: number;
}): RejectionReason[] {
  const { model, constraints: c } = opts;
  const reasons: RejectionReason[] = [];
  if (!model.enabled) reasons.push("model_disabled");
  if (!opts.providerAvailable) reasons.push("provider_not_configured");
  if (c.excludedModelIds?.includes(model.id)) reasons.push("model_excluded");
  if (c.excludedProviderIds?.includes(model.providerId)) reasons.push("provider_excluded");
  const reqs: CapabilityRequirements = {
    streaming: opts.requirements.streaming || c.requireStreaming === true,
    toolCalling: opts.requirements.toolCalling || c.requireToolCalling === true,
    jsonMode: opts.requirements.jsonMode || c.requireJsonMode === true,
    vision: opts.requirements.vision,
    documents: opts.requirements.documents,
  };
  for (const cap of missingCapabilities(model, reqs)) reasons.push(`missing_capability:${cap}`);
  if (model.contextWindow !== undefined && opts.estimatedInputTokens > model.contextWindow) reasons.push("context_window_exceeded");
  return reasons;
}

/** Constraint checks that depend on the candidate's estimates. */
export function constraintRejections(opts: {
  constraints: RoutingConstraints;
  costKnown: boolean;
  estimatedCostUsd?: number | undefined;
  estimatedLatencyMs: number;
  qualityScore?: number | undefined;
}): RejectionReason[] {
  const c = opts.constraints;
  const reasons: RejectionReason[] = [];
  if (c.maxEstimatedCostUsd !== undefined) {
    if (!opts.costKnown) reasons.push("cost_unknown_under_cost_constraint");
    else if ((opts.estimatedCostUsd ?? 0) > c.maxEstimatedCostUsd) reasons.push("cost_exceeds_limit");
  }
  if (c.maxLatencyMs !== undefined && opts.estimatedLatencyMs > c.maxLatencyMs) reasons.push("latency_exceeds_limit");
  if (c.minQualityScore !== undefined) {
    if (opts.qualityScore === undefined) reasons.push("quality_unknown_under_quality_constraint");
    else if (opts.qualityScore < c.minQualityScore) reasons.push("quality_below_minimum");
  }
  return reasons;
}
