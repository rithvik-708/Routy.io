import { describe, expect, it } from "vitest";
import { normalizeFinishReason, normalizeUsage } from "../../src/core/providers/openai-compatible.provider.js";
import type { ModelPricing } from "../../src/core/models/model.types.js";
import { estimateCost } from "../../src/pricing/cost-calculator.js";

const pricing: ModelPricing = {
  inputPerMillionTokens: 0.15,
  outputPerMillionTokens: 0.6,
  currency: "USD",
  version: "test-2026-01",
  source: "unit test fixture",
};

describe("estimateCost", () => {
  it("applies (in/1e6)*inPrice + (out/1e6)*outPrice", () => {
    const r = estimateCost({ inputTokens: 1_000_000, outputTokens: 500_000, totalTokens: 1_500_000, source: "provider" }, pricing);
    expect(r.status).toBe("estimated");
    expect(r.estimatedCostUsd).toBeCloseTo(0.15 + 0.3, 10);
    expect(r.pricingSnapshot).toEqual(pricing);
  });

  it("handles small counts precisely", () => {
    const r = estimateCost({ inputTokens: 12, outputTokens: 5, totalTokens: 17, source: "provider" }, pricing);
    expect(r.estimatedCostUsd).toBeCloseTo(12 * 0.15e-6 + 5 * 0.6e-6, 12);
  });

  it("returns null when pricing is unknown", () => {
    const r = estimateCost({ inputTokens: 10, outputTokens: 10, totalTokens: 20, source: "provider" }, null);
    expect(r).toEqual({ estimatedCostUsd: null, status: "pricing_unknown", pricingSnapshot: null });
  });

  it("returns null when usage was not reported", () => {
    const r = estimateCost({ inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" }, pricing);
    expect(r.estimatedCostUsd).toBeNull();
    expect(r.status).toBe("usage_unavailable");
  });

  it("returns null for partial usage rather than guessing", () => {
    const r = estimateCost({ inputTokens: 10, outputTokens: null, totalTokens: null, source: "provider" }, pricing);
    expect(r.status).toBe("usage_unavailable");
  });
});

describe("normalizeUsage", () => {
  it("maps provider usage", () => {
    expect(normalizeUsage({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 })).toEqual({
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 7,
      source: "provider",
    });
  });

  it("captures reasoning and cached token details when reported", () => {
    expect(
      normalizeUsage({
        prompt_tokens: 24,
        completion_tokens: 20,
        total_tokens: 44,
        prompt_tokens_details: { cached_tokens: 8 },
        completion_tokens_details: { reasoning_tokens: 20 },
      }),
    ).toEqual({ inputTokens: 24, outputTokens: 20, totalTokens: 44, reasoningTokens: 20, cachedInputTokens: 8, source: "provider" });
  });

  it("derives total only from reported parts", () => {
    expect(normalizeUsage({ prompt_tokens: 3, completion_tokens: 4 }).totalTokens).toBe(7);
    expect(normalizeUsage({ prompt_tokens: 3 }).totalTokens).toBeNull();
  });

  it("marks missing usage as unavailable", () => {
    expect(normalizeUsage(undefined).source).toBe("unavailable");
    expect(normalizeUsage(null).source).toBe("unavailable");
    expect(normalizeUsage({}).source).toBe("unavailable");
  });
});

describe("normalizeFinishReason", () => {
  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["tool_calls", "tool_calls"],
    ["function_call", "tool_calls"],
    ["content_filter", "content_filter"],
    [null, "unknown"],
    ["weird", "unknown"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeFinishReason(input)).toBe(expected);
  });
});
