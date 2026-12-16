import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAnthropicCosts, parseAnthropicUsage } from "../../src/audit/import/anthropic.js";
import { runImport } from "../../src/audit/import/cli.js";
import { parseOpenAICosts, parseOpenAIUsage } from "../../src/audit/import/openai.js";
import { baseModelId, summarize } from "../../src/audit/import/summarize.js";
import { loadPriceSheet } from "../../src/config/price-sheet.js";

const F = "tests/fixtures/audit";
const json = (n: string) => JSON.parse(readFileSync(join(F, n), "utf8"));
const sheet = loadPriceSheet("config/price-sheet.json");

describe("OpenAI usage + costs exports (#131)", () => {
  it("parses every page; input_tokens already include cached tokens", () => {
    const rows = parseOpenAIUsage(json("openai-usage.json"));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ day: "2026-12-01", model: "gpt-4.1-mini-2025-04-14", requests: 300, inputTokens: 600_000, cacheReadTokens: 400_000, outputTokens: 60_000 });
    expect(rows[2]!.day).toBe("2026-12-02");
  });

  it("takes the model from the line item", () => {
    const rows = parseOpenAICosts(json("openai-costs.json"));
    expect(rows.every((r) => r.model === "gpt-4.1-mini-2025-04-14")).toBe(true);
  });

  it("computed cost per model-month matches the billed cost (gpt-4.1-mini list prices)", () => {
    const s = summarize(parseOpenAIUsage(json("openai-usage.json")), parseOpenAICosts(json("openai-costs.json")), sheet, true);
    const row = s.rows.find((r) => r.model === "gpt-4.1-mini-2025-04-14")!;
    // Hand: uncached 400k × 0.40 + cached 600k × 0.10 + output 100k × 1.60, per million = 0.16 + 0.06 + 0.16.
    expect(row.computedUsd).toBeCloseTo(0.38, 9);
    expect(row.billedUsd).toBeCloseTo(0.38, 9);
    expect(Math.abs(row.diffPct!)).toBeLessThan(2);
    expect(row).toMatchObject({ month: "2026-12", requests: 500, priceStatus: "priced", priceRef: "openai:gpt-4.1-mini" });
  });

  it("reports models missing from the price sheet instead of guessing", () => {
    const s = summarize(parseOpenAIUsage(json("openai-usage.json")), [], sheet, false);
    const ft = s.rows.find((r) => r.model.startsWith("ft:"))!;
    expect(ft.computedUsd).toBeNull();
    expect(ft.priceStatus).toBe("unpriced");
    expect(s.warnings.some((w) => w.includes("ft:gpt-4.1-mini") && w.includes("not in the price sheet"))).toBe(true);
  });
});

describe("Anthropic usage + cost reports (#131)", () => {
  it("adds cache reads and writes to input (Anthropic excludes them)", () => {
    const [r] = parseAnthropicUsage(json("anthropic-usage.json"));
    expect(r).toMatchObject({ inputTokens: 1_040_000, cacheReadTokens: 900_000, cacheWriteTokens: 40_000, requests: null });
  });

  it("reads cost amounts as cents", () => {
    const rows = parseAnthropicCosts(json("anthropic-costs.json"));
    expect(rows.filter((r) => r.model === "claude-sonnet-5-5").reduce((a, r) => a + r.usd, 0)).toBeCloseTo(0.59, 9);
  });

  it("computed equals billed for claude-sonnet-5-5 and flags the unmatched web-search cost", () => {
    const s = summarize(parseAnthropicUsage(json("anthropic-usage.json")), parseAnthropicCosts(json("anthropic-costs.json")), sheet, true);
    const row = s.rows[0]!;
    // Hand: 100k × 2 + 900k × 0.10 + 40k × 2.50 + 20k × 10, per million = 0.20 + 0.09 + 0.10 + 0.20.
    expect(row.computedUsd).toBeCloseTo(0.59, 9);
    expect(row.billedUsd).toBeCloseTo(0.59, 9);
    expect(row.diffPct).toBeCloseTo(0, 6);
    expect(s.warnings.some((w) => w.includes("non-token costs"))).toBe(true);
  });
});

describe("audit:import CLI", () => {
  it("writes the daily table, the model-month table and usage.json", () => {
    const out = mkdtempSync(join(tmpdir(), "routy-audit-"));
    const r = runImport({
      out,
      openaiUsage: join(F, "openai-usage.json"),
      openaiCosts: join(F, "openai-costs.json"),
      anthropicUsage: join(F, "anthropic-usage.json"),
      anthropicCosts: join(F, "anthropic-costs.json"),
    });
    expect(r.usageRows).toBe(4);
    const monthly = readFileSync(join(out, "usage-by-model-month.csv"), "utf8");
    expect(monthly.split("\n")[0]).toContain("computed_usd");
    expect(monthly).toContain("claude-sonnet-5-5");
    const parsed = JSON.parse(readFileSync(join(out, "usage.json"), "utf8"));
    expect(parsed.kind).toBe("routy.audit.usage.v1");
  });

  it("strips dated snapshot suffixes for price lookup", () => {
    expect(baseModelId("gpt-4o-2024-08-06")).toBe("gpt-4o");
    expect(baseModelId("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(baseModelId("gpt-4.1-mini")).toBe("gpt-4.1-mini");
  });
});
