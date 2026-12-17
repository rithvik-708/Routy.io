import type { CloudPrincipal } from "../api/middleware/authentication.js";
import { planFeatureUnavailable, routingDisabled } from "../utils/errors.js";
import type { Plan } from "./plans.js";
import { AUTO_MODEL_IDS } from "./resolve-model.js";

/** An environment's mode (contract C9): `control.environments.mode`. */
export type EnvironmentMode = CloudPrincipal["mode"];

/**
 * Routing of explicit models (mode `auto`, contract C9) ships with GW-9. Until then an
 * environment set to `auto` behaves as `shadow`, and the capabilities endpoint leaves it out.
 */
export const EXPLICIT_ROUTING_SHIPPED = false;

export interface EffectiveModeInput {
  plan: Plan;
  mode: EnvironmentMode;
  /** ROUTY_PASSTHROUGH=1: overrides every environment. */
  killSwitch: boolean;
  /** Defaults to EXPLICIT_ROUTING_SHIPPED. */
  explicitRouting?: boolean;
}

/**
 * The mode a request runs in (C8, C9): the kill switch beats everything; `auto` is `shadow` on
 * the Free plan (the dashboard leaves the setting alone, so routing returns with the plan) and
 * while explicit routing has not shipped.
 */
export function effectiveMode(i: EffectiveModeInput): EnvironmentMode {
  if (i.killSwitch) return "passthrough";
  if (i.mode !== "auto") return i.mode;
  return i.plan !== "free" && (i.explicitRouting ?? EXPLICIT_ROUTING_SHIPPED) ? "auto" : "shadow";
}

/** "auto" and "routy/auto": let Routy choose the model. */
export const isAutoModel = (model: string): boolean => AUTO_MODEL_IDS.includes(model);

/** Whether a request for model "auto" may be routed (C8, C9). Throws the C11.5 errors. */
export function assertAutoAllowed(principal: CloudPrincipal, mode: EnvironmentMode, appUrl: string): void {
  if (principal.effectivePlan === "free") throw planFeatureUnavailable(appUrl);
  if (mode === "passthrough") throw routingDisabled(appUrl, principal.projectSlug);
}
