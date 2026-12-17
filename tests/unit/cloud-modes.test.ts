import { describe, expect, it } from "vitest";
import type { CloudPrincipal } from "../../src/api/middleware/authentication.js";
import { assertAutoAllowed, effectiveMode, isAutoModel, type EnvironmentMode } from "../../src/cloud/modes.js";
import type { Plan } from "../../src/cloud/plans.js";
import { RoutyError } from "../../src/utils/errors.js";

// GW-4: the effective-mode table (plan × environment mode × kill switch × GW-9 flag), contract C8/C9.

describe("effectiveMode", () => {
  const table: Array<[Plan, EnvironmentMode, EnvironmentMode, EnvironmentMode]> = [
    // plan, environment mode, before GW-9, once GW-9 ships
    ["free", "shadow", "shadow", "shadow"],
    ["free", "passthrough", "passthrough", "passthrough"],
    ["free", "auto", "shadow", "shadow"],
    ["pro", "shadow", "shadow", "shadow"],
    ["pro", "passthrough", "passthrough", "passthrough"],
    ["pro", "auto", "shadow", "auto"],
    ["enterprise", "shadow", "shadow", "shadow"],
    ["enterprise", "passthrough", "passthrough", "passthrough"],
    ["enterprise", "auto", "shadow", "auto"],
  ];

  it.each(table)("%s / %s → %s (GW-9: %s)", (plan, mode, before, after) => {
    expect(effectiveMode({ plan, mode, killSwitch: false, explicitRouting: false })).toBe(before);
    expect(effectiveMode({ plan, mode, killSwitch: false, explicitRouting: true })).toBe(after);
    expect(effectiveMode({ plan, mode, killSwitch: false })).toBe(after); // shipped
    for (const explicitRouting of [false, true]) expect(effectiveMode({ plan, mode, killSwitch: true, explicitRouting })).toBe("passthrough");
  });
});

describe("model auto", () => {
  const principal = (effectivePlan: Plan): CloudPrincipal => ({
    kind: "cloud",
    keyId: "k",
    orgId: "o",
    projectId: "p",
    projectSlug: "shop",
    environmentId: "e",
    environment: "production",
    effectivePlan,
    mode: "shadow",
    strategy: "balanced",
    dailySpendCapUsd: null,
    dailyRequestLimit: null,
  });
  const codeOf = (fn: () => void) => {
    try {
      fn();
      return null;
    } catch (err) {
      return err instanceof RoutyError ? [err.status, err.code] : err;
    }
  };

  it("is only the two ids of C11.6 rule 1", () => {
    expect(["auto", "routy/auto", "AUTO", "auto-1", "gpt-4o"].map(isAutoModel)).toEqual([true, true, false, false, false]);
  });

  it("needs Pro, then an environment that isn't passthrough", () => {
    expect(codeOf(() => assertAutoAllowed(principal("free"), "shadow", "https://app"))).toEqual([403, "plan_feature_unavailable"]);
    expect(codeOf(() => assertAutoAllowed(principal("free"), "passthrough", "https://app"))).toEqual([403, "plan_feature_unavailable"]);
    expect(codeOf(() => assertAutoAllowed(principal("pro"), "passthrough", "https://app"))).toEqual([400, "routing_disabled"]);
    expect(codeOf(() => assertAutoAllowed(principal("pro"), "shadow", "https://app"))).toBeNull();
    expect(codeOf(() => assertAutoAllowed(principal("enterprise"), "auto", "https://app"))).toBeNull();
  });
});
