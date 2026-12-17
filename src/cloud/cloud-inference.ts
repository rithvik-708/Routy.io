import type { CloudPrincipal } from "../api/middleware/authentication.js";
import type { InferenceTarget } from "../core/inference/inference.service.js";
import type { ModelConfig } from "../core/models/model.types.js";
import type { RoutingOverrides, RoutingService } from "../core/routing/routing.service.js";
import type { SessionRef } from "../core/sessions/session.types.js";
import type { RequestTelemetry } from "../observability/telemetry.service.js";
import { assertAutoAllowed, effectiveMode, isAutoModel, type EnvironmentMode } from "./modes.js";
import type { TenantRouting } from "./tenant-routing.js";
import type { TenantRuntime, TenantTarget } from "./tenant-runtime.js";
import type { UsageCounter } from "./usage-counter.js";

/** How one tenant request runs, decided before anything is sent. */
export interface CloudRequest {
  /** The effective mode (C8, C9). */
  mode: EnvironmentMode;
  /** The named model on the tenant's credential; null for model "auto". */
  target: TenantTarget | null;
  /** The tenant's routing; null in passthrough (no routing, shadow or sessions). */
  routing: RoutingService | null;
  /** The environment's strategy and mode, instead of the routing config's. */
  overrides: RoutingOverrides;
  /** The provider holding the tenant's key for a model routing chose. */
  targetFor(model: ModelConfig): InferenceTarget;
  /** The session as stored: namespaced per environment, so two tenants never share one. */
  sessionRef(ref: SessionRef): SessionRef;
}

export interface CloudInferenceOptions {
  tenants: TenantRuntime;
  routing: TenantRouting;
  usage: UsageCounter;
  /** ROUTY_PASSTHROUGH, or routing disabled in the cloud routing config. */
  killSwitch: boolean;
}

/** Routy Cloud's side of the inference routes: whose request, in which mode, on which key. */
export class CloudInference {
  constructor(private readonly opts: CloudInferenceOptions) {}

  /** Count an authenticated request (C10: whatever its outcome). */
  count(principal: CloudPrincipal): void {
    this.opts.usage.countRequest(principal);
  }

  /** Add the finished request's tokens and cost to the daily totals. A request whose telemetry row is dropped still counts. */
  finished(principal: CloudPrincipal, t: RequestTelemetry): void {
    const cost = (t.estimatedCostUsd ?? 0) + (t.discardedAttemptsCostUsd ?? 0);
    this.opts.usage.addUsage(principal, {
      inputTokens: t.usage.inputTokens,
      outputTokens: t.usage.outputTokens,
      cachedInputTokens: t.usage.cachedInputTokens ?? null,
      costUsd: cost > 0 ? cost : null,
    });
  }

  /**
   * Resolve the requested model and the mode, then check the spend cap, in the order of
   * contract C10. Throws the C11.5 errors.
   */
  async prepare(principal: CloudPrincipal, model: string): Promise<CloudRequest> {
    const { tenants, routing, usage } = this.opts;
    const [ctx] = await Promise.all([tenants.contextFor(principal), usage.ready(principal)]);
    const mode = effectiveMode({ plan: principal.effectivePlan, mode: principal.mode, killSwitch: this.opts.killSwitch });
    const auto = isAutoModel(model);
    if (auto) assertAutoAllowed(principal, mode, ctx.appUrl);
    const target = auto ? null : tenants.target(ctx, model);
    usage.assertUnderSpendCap(principal, ctx.appUrl);
    const tenant = { projectId: principal.projectId, environmentId: principal.environmentId, apiKeyId: principal.keyId };
    return {
      mode,
      target,
      routing: mode === "passthrough" ? null : routing.serviceFor(ctx),
      overrides: { strategy: principal.strategy, explicitModelMode: "shadow" },
      targetFor: (m) => tenants.targetFor(ctx, m),
      sessionRef: (ref) => ({ ...ref, id: `${principal.environmentId}:${ref.id}`, clientId: ref.id, tenant }),
    };
  }
}
