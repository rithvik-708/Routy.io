import { describe, expect, it } from "vitest";
import { ProviderHealthTracker } from "../../src/core/providers/health-tracker.js";
import { PROVIDER_FAILURE_CODES } from "../../src/core/routing/stats/routing-stats.js";

describe("a 429 says nothing about the model (R-16)", () => {
  it("does not change model or provider health", () => {
    const h = new ProviderHealthTracker();
    for (let i = 0; i < 5; i++) h.recordFailure("m", "rate_limit");
    expect(h.get("m")?.status ?? "unknown").toBe("unknown");
    h.recordFailure("m", "unavailable");
    expect(h.get("m")?.status).toBe("degraded");
  });

  it("is not a provider failure for routing stats", () => {
    expect(PROVIDER_FAILURE_CODES.has("provider_rate_limited")).toBe(false);
    expect(PROVIDER_FAILURE_CODES.has("provider_unavailable")).toBe(true);
  });
});
