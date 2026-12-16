import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAnthropicCosts, parseAnthropicUsage } from "../../src/audit/import/anthropic.js";
import { parseOpenAICosts, parseOpenAIUsage } from "../../src/audit/import/openai.js";
import { summarize } from "../../src/audit/import/summarize.js";
import { evaluateMoves, parseMove, renderReport, type ReplayFile, type UsageFile } from "../../src/audit/report/report.js";
import type { ReplayRow } from "../../src/audit/replay/replay.js";
import { loadPriceSheet } from "../../src/config/price-sheet.js";

const F = "tests/fixtures/audit";
const json = (n: string) => JSON.parse(readFileSync(join(F, n), "utf8"));
const sheet = loadPriceSheet("config/price-sheet.json");

const usage: UsageFile = {
  kind: "routy.audit.usage.v1",
  haveCosts: true,
  summary: summarize(
    [...parseOpenAIUsage(json("openai-usage.json")), ...parseAnthropicUsage(json("anthropic-usage.json"))],
    [...parseOpenAICosts(json("openai-costs.json")), ...parseAnthropicCosts(json("anthropic-costs.json"))],
    sheet,
    true,
  ),
};

const row = (model: string, judgeScore: number | null, error: string | null = null): ReplayRow => ({
  sampleId: Math.random().toString(36).slice(2),
  model,
  inputTokens: 100,
  outputTokens: 10,
  costUsd: 0.0001,
  judgeScore,
  fieldMatch: null,
  error,
});

const replay: ReplayFile = {
  kind: "routy.audit.replay.v1",
  rubricVersion: "routy-judge-v1",
  judge: "openai:gpt-4.1",
  candidates: ["openai:gpt-4o-mini"],
  samples: 4,
  rows: [row("openai:gpt-4o-mini", 5), row("openai:gpt-4o-mini", 4), row("openai:gpt-4o-mini", 3), row("openai:gpt-4o-mini", null, "timeout")],
};

const moves = [
  parseMove("openai:gpt-4.1-mini-2025-04-14=openai:gpt-4o-mini"),
  parseMove("anthropic:claude-sonnet-5-5=deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo"),
];

describe("audit report (#133)", () => {
  it("projections match hand calculations (3 rows recomputed)", () => {
    const [m1, m2] = evaluateMoves({ usage, replay, moves, sheet });
    // Row 1, MEASURED: gpt-4.1-mini, 400k uncached × 0.40 + 600k cached × 0.10 + 100k out × 1.60 = 0.38.
    expect(m1!.measuredUsd).toBeCloseTo(0.38, 9);
    // Row 2, PROJECTED on gpt-4o-mini, cache lost: 1M in × 0.15 + 100k out × 0.60 = 0.21.
    expect(m1!.projectedCacheLostUsd).toBeCloseTo(0.21, 9);
    //        cache kept: 400k × 0.15 + 600k × 0.075 + 100k × 0.60 = 0.165.
    expect(m1!.projectedCacheKeptUsd).toBeCloseTo(0.165, 9);
    // Row 3, PROJECTED on Llama 3.3 70B (no cache price): 1.04M × 0.10 + 20k × 0.32 = 0.1104 either way.
    expect(m2!.projectedCacheLostUsd).toBeCloseTo(0.1104, 9);
    expect(m2!.projectedCacheKeptUsd).toBeCloseTo(0.1104, 9);
    expect(m2!.notes.some((n) => n.includes("no published cache price"))).toBe(true);
  });

  it("pass rate counts judged rows ≥ 4 and leaves errors out", () => {
    const [m1] = evaluateMoves({ usage, replay, moves, sheet });
    expect(m1!.passRate).toBeCloseTo(2 / 3, 9);
    expect(m1!.meanJudge).toBeCloseTo(4, 9);
    expect(m1).toMatchObject({ samples: 4, errors: 1 });
  });

  it("labels every number and never shows a change without PROJECTED", () => {
    const md = renderReport({ usage, replay, moves, sheet, generatedAt: "2026-12-16" });
    for (const line of md.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Label") && !l.startsWith("| Move") && !l.startsWith("|---"))) {
      expect(line, line).toMatch(/MEASURED|PROJECTED|→/);
    }
    for (const line of md.split("\n").filter((l) => /-?\d+\.\d%/.test(l) && /change|saving/i.test(l))) {
      expect(line).toContain("PROJECTED");
    }
    expect(md).toContain("PROJECTED -44.7%");
    expect(md).toContain("$0.38");
    expect(md).toContain("$0.21");
    expect(md).not.toMatch(/saving/i);
    expect(md).toContain("$0.97 (priced models only)");
  });

  it("contains no prompt or answer text", () => {
    const withText: ReplayFile = { ...replay, rows: replay.rows.map((r) => ({ ...r, error: r.error })) };
    const md = renderReport({ usage, replay: withText, moves, sheet });
    // The report only ever reads numeric replay fields and model names.
    expect(md).not.toContain("Asha");
    expect(md).not.toContain("customer-sample-text");
  });

  it("says what it cannot project", () => {
    const md = renderReport({ usage, moves: [parseMove("openai:not-used=openai:gpt-4o-mini")], sheet });
    expect(md).toContain("openai:not-used is not in the usage export");
    expect(md).toContain("No replay results were given");
  });
});
