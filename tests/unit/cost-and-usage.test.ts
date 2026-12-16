import { describe, expect, it } from "vitest";
import { normalizeFinishReason, normalizeUsage } from "../../src/core/providers/openai-compatible.provider.js";
import type { ModelPricing } from "../../src/core/models/model.types.js";
import { estimateCost, priceTokens } from "../../src/pricing/cost-calculator.js";
import { fromAnthropicUsage, toAnthropicUsage } from "../../src/core/inference/usage.js";
import { estimateCandidateCost } from "../../src/core/routing/pricing/candidate-cost-estimator.js";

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

// Anthropic's published Claude Sonnet 4.x list prices (USD per million tokens):
// input 3, output 15, cache read 0.30, cache write (5-minute) 3.75.
const sonnet: ModelPricing = {
  inputPerMillionTokens: 3,
  outputPerMillionTokens: 15,
  cacheReadPerMillionTokens: 0.3,
  cacheWritePerMillionTokens: 3.75,
  currency: "USD",
  version: "anthropic-test",
  source: "unit test fixture",
};

describe("estimateCost with prompt caching (#128)", () => {
  it("prices cache reads at the cache-read price: 1M input, 900k cached", () => {
    const r = estimateCost(
      { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000, cachedInputTokens: 900_000, source: "provider" },
      sonnet,
    );
    // Hand calculation: 100k uncached × $3/M + 900k cached × $0.30/M = 0.30 + 0.27.
    expect(r.status).toBe("estimated");
    expect(Math.abs((r.estimatedCostUsd ?? NaN) - 0.57)).toBeLessThan(1e-9);
  });

  it("prices cache writes, reads, uncached input and output separately", () => {
    const r = estimateCost(
      {
        inputTokens: 200_000,
        outputTokens: 10_000,
        totalTokens: 210_000,
        cachedInputTokens: 120_000,
        cacheWriteInputTokens: 50_000,
        source: "provider",
      },
      sonnet,
    );
    // 30k × 3 + 120k × 0.3 + 50k × 3.75 + 10k × 15, per million.
    const hand = (30_000 * 3 + 120_000 * 0.3 + 50_000 * 3.75 + 10_000 * 15) / 1e6;
    expect(Math.abs((r.estimatedCostUsd ?? NaN) - hand)).toBeLessThan(1e-9);
    expect(r.status).toBe("estimated");
  });

  it("falls back to the full input price without cache prices, and says so", () => {
    const r = estimateCost(
      { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000, cachedInputTokens: 900_000, source: "provider" },
      pricing,
    );
    expect(r.estimatedCostUsd).toBeCloseTo(0.15, 10);
    expect(r.status).toBe("estimated_without_cache_prices");
  });

  it("stays 'estimated' without cache prices when nothing was cached", () => {
    const r = estimateCost({ inputTokens: 1_000, outputTokens: 0, totalTokens: 1_000, cachedInputTokens: 0, source: "provider" }, pricing);
    expect(r.status).toBe("estimated");
  });

  it("clamps cache counts that exceed the input they are part of", () => {
    const { usd } = priceTokens({ inputTokens: 100, outputTokens: 0, cachedInputTokens: 500, cacheWriteInputTokens: 500 }, sonnet);
    expect(usd).toBeCloseTo((100 * 0.3) / 1e6, 15);
  });

  it("candidate estimates can include expected cache reads", () => {
    const out = { expectedTokens: 0, lowerBound: 0, upperBound: 0, confidence: 1, source: "heuristic" as const };
    const cold = estimateCandidateCost(1_000_000, out, sonnet);
    const warm = estimateCandidateCost(1_000_000, out, sonnet, 900_000);
    expect(cold.known && cold.expectedUsd).toBeCloseTo(3, 10);
    expect(warm.known && warm.expectedUsd).toBeCloseTo(0.57, 10);
  });
});

describe("Anthropic token semantics (#128)", () => {
  it("adds cache reads and writes to input_tokens (Anthropic excludes them, TokenUsage includes them)", () => {
    const u = fromAnthropicUsage({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 });
    expect(u).toEqual({
      inputTokens: 1_050,
      outputTokens: 20,
      totalTokens: 1_070,
      cachedInputTokens: 900,
      cacheWriteInputTokens: 50,
      source: "provider",
    });
  });

  it("round-trips back to Anthropic counts", () => {
    const back = toAnthropicUsage(fromAnthropicUsage({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 }));
    expect(back).toEqual({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 });
  });

  it("subtracts OpenAI-reported cached tokens for Anthropic clients", () => {
    const u = normalizeUsage({ prompt_tokens: 1_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 } });
    expect(toAnthropicUsage(u)).toEqual({ input_tokens: 200, output_tokens: 10, cache_read_input_tokens: 800 });
  });

  it("reads cache writes from OpenAI-compatible upstreams (OpenRouter and LiteLLM shapes)", () => {
    const openrouter = normalizeUsage({ prompt_tokens: 1_000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 600 } });
    const litellm = normalizeUsage({ prompt_tokens: 1_000, completion_tokens: 1, cache_creation_input_tokens: 600 });
    expect(openrouter.cacheWriteInputTokens).toBe(600);
    expect(litellm.cacheWriteInputTokens).toBe(600);
    const r = estimateCost(litellm, sonnet);
    expect(Math.abs((r.estimatedCostUsd ?? NaN) - (400 * 3 + 600 * 3.75 + 15) / 1e6)).toBeLessThan(1e-12);
  });

  it("marks missing Anthropic usage as unavailable", () => {
    expect(fromAnthropicUsage(undefined).source).toBe("unavailable");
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
