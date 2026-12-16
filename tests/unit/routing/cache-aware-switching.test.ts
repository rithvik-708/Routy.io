import { describe, expect, it } from "vitest";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import type { ModelCandidate } from "../../../src/core/routing/routing.types.js";
import { cacheSwitchCheck } from "../../../src/core/routing/session/session-affinity.js";

/** Only the fields cacheSwitchCheck reads. */
function cand(modelId: string, expectedUsd: number, pricing: { in: number; out: number; read?: number } | null, estimatedInputTokens = 51_000): ModelCandidate {
  return {
    modelId,
    estimatedInputTokens,
    cost: { known: true, expectedUsd, lowerUsd: expectedUsd, upperUsd: expectedUsd, pricingVersion: "t" },
    model: {
      id: modelId,
      pricing: pricing
        ? {
            inputPerMillionTokens: pricing.in,
            outputPerMillionTokens: pricing.out,
            ...(pricing.read !== undefined ? { cacheReadPerMillionTokens: pricing.read } : {}),
            currency: "USD",
            version: "t",
            source: "test",
          }
        : null,
    },
  } as unknown as ModelCandidate;
}

describe("cacheSwitchCheck (#137)", () => {
  // Current model: $3/M input, $0.30/M cache read. A 50k-token cached prefix is worth
  // 50_000 × (3 − 0.30) / 1e6 = $0.135 on the current model, lost on a switch.
  const cur = cand("sonnet", 0.2, { in: 3, out: 15, read: 0.3 });

  it("a 50k-token cached conversation stays when the projected saving does not beat the cache loss", () => {
    const alt = cand("cheaper", 0.1, { in: 1, out: 5 }); // saves $0.10 before cache, less than $0.135
    const r = cacheSwitchCheck(50_000, cur, alt)!;
    expect(r.switchingCostUsd).toBeCloseTo(0.135, 10);
    expect(r.projectedSavingUsd).toBeCloseTo(0.1 - 0.135, 10);
    expect(r.worthIt).toBe(false);
    expect(r.reason).toContain("50000 cached prompt tokens");
  });

  it("switches when the projected saving beats the cache loss", () => {
    const alt = cand("much-cheaper", 0.02, { in: 0.1, out: 0.4 }); // saves $0.18 > $0.135
    const r = cacheSwitchCheck(50_000, cur, alt)!;
    expect(r.projectedSavingUsd).toBeCloseTo(0.18 - 0.135, 10);
    expect(r.worthIt).toBe(true);
  });

  it("has no opinion without a cached prefix, a cache-read price or known costs", () => {
    const alt = cand("cheaper", 0.1, { in: 1, out: 5 });
    expect(cacheSwitchCheck(null, cur, alt)).toBeNull();
    expect(cacheSwitchCheck(0, cur, alt)).toBeNull();
    expect(cacheSwitchCheck(50_000, cand("no-cache-price", 0.2, { in: 3, out: 15 }), alt)).toBeNull();
    expect(cacheSwitchCheck(50_000, cand("unpriced", 0.2, null), alt)).toBeNull();
    const unknown = { ...alt, cost: { known: false } } as unknown as ModelCandidate;
    expect(cacheSwitchCheck(50_000, cur, unknown)).toBeNull();
  });

  it("never vetoes a switch to a pricier model (a quality or latency switch, not a cost one)", () => {
    expect(cacheSwitchCheck(50_000, cur, cand("better", 0.5, { in: 10, out: 30 }))).toBeNull();
    expect(cacheSwitchCheck(50_000, cur, cand("same-price", 0.2, { in: 3, out: 15 }))).toBeNull();
  });

  it("never counts more cached tokens than the request has", () => {
    const small = cand("sonnet", 0.2, { in: 3, out: 15, read: 0.3 }, 10_000);
    const r = cacheSwitchCheck(50_000, small, cand("cheaper", 0.1, { in: 1, out: 5 }))!;
    expect(r.switchingCostUsd).toBeCloseTo((10_000 * 2.7) / 1e6, 10);
  });
});

describe("defaults do not change existing behaviour (#137)", () => {
  it("chat sessions keep defaultAffinity unless chatDefaultAffinity is set", () => {
    const cfg = parseRoutingConfig({});
    expect(cfg.session.defaultAffinity).toBe("adaptive");
    expect(cfg.session.chatDefaultAffinity).toBeUndefined();
    expect(cfg.session.cacheAwareSwitching).toBe(false);
    expect(parseRoutingConfig({ session: { chatDefaultAffinity: "strict" } }).session.chatDefaultAffinity).toBe("strict");
  });
});
