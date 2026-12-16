import type { PriceSheet } from "../../config/price-sheet.js";
import { priceTokens } from "../../pricing/cost-calculator.js";
import type { ImportSummary, ModelMonth } from "../import/summarize.js";
import { resolvePrice } from "../import/summarize.js";
import type { ReplayRow } from "../replay/replay.js";
import { parseModelRef } from "../replay/replay.js";

export interface UsageFile {
  kind: "routy.audit.usage.v1";
  haveCosts: boolean;
  summary: ImportSummary;
}

export interface ReplayFile {
  kind: "routy.audit.replay.v1";
  rubricVersion: string;
  judge: string | null;
  candidates: string[];
  samples: number;
  rows: ReplayRow[];
}

/** A proposed move: traffic of `from` (provider:model as in the export) to `to` (a replayed candidate). */
export interface Move {
  from: string;
  to: string;
}

export function parseMove(s: string): Move {
  const i = s.indexOf("=");
  if (i <= 0 || i === s.length - 1) throw new Error(`move '${s}' must be from=to, e.g. openai:gpt-4o=deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo`);
  return { from: s.slice(0, i), to: s.slice(i + 1) };
}

export interface ReportInput {
  usage: UsageFile;
  replay?: ReplayFile | undefined;
  moves: Move[];
  sheet: PriceSheet;
  /** Judge score that counts as a pass (default 4 of 5). */
  passScore?: number;
  generatedAt?: string;
}

export interface MoveResult {
  move: Move;
  /** MEASURED: the from-model's measured cost (price sheet), summed over the export window. */
  measuredUsd: number | null;
  /** PROJECTED: measured tokens at the target's prices, cached input priced as full input (cache lost). */
  projectedCacheLostUsd: number | null;
  /** PROJECTED: as above, but cache reads and writes keep the target's cache prices (if it caches the same prefix). */
  projectedCacheKeptUsd: number | null;
  /** MEASURED on the replay: share of samples that passed. */
  passRate: number | null;
  meanJudge: number | null;
  meanFieldMatch: number | null;
  samples: number;
  errors: number;
  notes: string[];
}

const usd = (n: number | null) => (n === null ? "n/a" : `$${n.toFixed(2)}`);
const int = (n: number | null) => (n === null ? "n/a" : n.toLocaleString("en-US"));
const pct = (n: number | null) => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

function totals(rows: ModelMonth[]) {
  return rows.reduce(
    (a, r) => {
      a.input += r.inputTokens;
      a.cacheRead += r.cacheReadTokens;
      a.cacheWrite += r.cacheWriteTokens;
      a.output += r.outputTokens;
      a.requests = a.requests === null || r.requests === null ? null : a.requests + r.requests;
      a.computed = a.computed === null || r.computedUsd === null ? null : a.computed + r.computedUsd;
      a.billed = r.billedUsd === null ? a.billed : (a.billed ?? 0) + r.billedUsd;
      return a;
    },
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 as number | null, computed: 0 as number | null, billed: null as number | null },
  );
}

/** Pass = judge score ≥ passScore when judged; otherwise an exact field match of 1. */
function replayStats(rows: ReplayRow[], passScore: number) {
  const ok = rows.filter((r) => r.error === null);
  const pass = ok.filter((r) => (r.judgeScore !== null ? r.judgeScore >= passScore : r.fieldMatch === 1));
  const judged = ok.filter((r) => r.judgeScore !== null);
  const fm = ok.filter((r) => r.fieldMatch !== null);
  return {
    samples: rows.length,
    errors: rows.length - ok.length,
    passRate: ok.length ? pass.length / ok.length : null,
    meanJudge: judged.length ? judged.reduce((a, r) => a + r.judgeScore!, 0) / judged.length : null,
    meanFieldMatch: fm.length ? fm.reduce((a, r) => a + r.fieldMatch!, 0) / fm.length : null,
  };
}

export function evaluateMoves(input: ReportInput): MoveResult[] {
  const passScore = input.passScore ?? 4;
  return input.moves.map((move) => {
    const notes: string[] = [];
    const fromRows = input.usage.summary.rows.filter((r) => `${r.provider}:${r.model}` === move.from);
    if (fromRows.length === 0) notes.push(`${move.from} is not in the usage export.`);
    const t = totals(fromRows);
    const to = parseModelRef(move.to);
    const entry = resolvePrice(input.sheet, to.provider, to.model);
    if (!entry) notes.push(`${move.to} is not in the price sheet, so it cannot be projected.`);
    let lost: number | null = null;
    let kept: number | null = null;
    if (entry && fromRows.length) {
      lost = r6(priceTokens({ inputTokens: t.input, outputTokens: t.output }, entry.pricing).usd);
      kept = r6(priceTokens({ inputTokens: t.input, outputTokens: t.output, cachedInputTokens: t.cacheRead, cacheWriteInputTokens: t.cacheWrite }, entry.pricing).usd);
      if (t.cacheRead > 0 && entry.pricing.cacheReadPerMillionTokens === undefined) notes.push(`${move.to} has no published cache price: the cache-kept projection equals the cache-lost one.`);
    }
    const rows = input.replay?.rows.filter((r) => r.model === move.to) ?? [];
    if (!input.replay) notes.push("No replay results were given: quality is unknown.");
    else if (rows.length === 0) notes.push(`${move.to} was not replayed.`);
    const s = replayStats(rows, passScore);
    return {
      move,
      measuredUsd: t.computed === null ? null : r6(t.computed),
      projectedCacheLostUsd: lost,
      projectedCacheKeptUsd: kept,
      passRate: s.passRate,
      meanJudge: s.meanJudge,
      meanFieldMatch: s.meanFieldMatch,
      samples: s.samples,
      errors: s.errors,
      notes,
    };
  });
}

function confidence(samples: number): string {
  if (samples >= 150) return "moderate (≥150 replayed samples)";
  if (samples >= 50) return "limited (50-149 replayed samples)";
  return "low (fewer than 50 replayed samples)";
}

/**
 * The audit report as markdown (print to PDF from any markdown viewer). Every number is
 * labelled MEASURED (from the export or the replay) or PROJECTED (what a move would cost). It
 * contains model names and numbers only, never prompt or answer text.
 */
export function renderReport(input: ReportInput): string {
  const rows = input.usage.summary.rows;
  const months = [...new Set(rows.map((r) => r.month))].sort();
  const moves = evaluateMoves(input);
  const passScore = input.passScore ?? 4;
  const L: string[] = [];
  L.push("# Routy LLM Spend Audit");
  L.push("");
  L.push(`Generated ${input.generatedAt ?? new Date().toISOString().slice(0, 10)} · export window: ${months.length ? `${months[0]} to ${months.at(-1)}` : "empty"}`);
  L.push("");
  L.push("**How to read this report.** **MEASURED** numbers come from your provider usage export (priced at list prices) or from the replay of your approved samples. **PROJECTED** numbers are what your measured tokens would cost on another model. They assume the same traffic, and they are not a guarantee.");
  L.push("");

  L.push("## 1. Where your spend goes (MEASURED)");
  L.push("");
  L.push("Grouped by model. Usage exports carry no feature breakdown.");
  L.push("");
  L.push("| Label | Month | Model | Requests | Input tokens | of which cache reads | Cache writes | Output tokens | Cost at list prices | Billed |");
  L.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of rows) {
    L.push(`| MEASURED | ${r.month} | ${r.provider}:${r.model} | ${int(r.requests)} | ${int(r.inputTokens)} | ${int(r.cacheReadTokens)} | ${int(r.cacheWriteTokens)} | ${int(r.outputTokens)} | ${usd(r.computedUsd)} | ${input.usage.haveCosts ? usd(r.billedUsd) : "no cost export"} |`);
  }
  const all = totals(rows);
  const priced = rows.filter((r) => r.computedUsd !== null);
  const pricedTotal = priced.reduce((a, r) => a + r.computedUsd!, 0);
  const totalCost = priced.length === rows.length ? usd(pricedTotal) : `${usd(pricedTotal)} (priced models only)`;
  L.push(`| MEASURED | total | all models | ${int(all.requests)} | ${int(all.input)} | ${int(all.cacheRead)} | ${int(all.cacheWrite)} | ${int(all.output)} | ${totalCost} | ${input.usage.haveCosts ? usd(all.billed) : "no cost export"} |`);
  L.push("");
  const diffs = rows.filter((r) => r.diffPct !== null && Math.abs(r.diffPct) > 2);
  if (diffs.length) {
    L.push("Rows where the cost at list prices differs from the billed amount by more than 2% (MEASURED):");
    for (const r of diffs) L.push(`- ${r.provider}:${r.model} ${r.month}: ${r.diffPct!.toFixed(1)}% (discounts, credits, tiers or prices not in the sheet)`);
    L.push("");
  }

  L.push("## 2. Candidate moves");
  L.push("");
  if (moves.length === 0) L.push("No moves were evaluated.");
  else {
    L.push(`Pass = judge score ≥ ${passScore}/5 (or, without a judge, an exact field match). "Cache lost" prices every input token at the new model's full input price: a new model does not have your cached prefix. "Cache kept" assumes the new model caches the same prefix at its own cache price.`);
    L.push("");
    L.push("| Move | Replay pass rate (MEASURED) | Mean judge (MEASURED) | Mean field match (MEASURED) | Samples | Cost now (MEASURED) | PROJECTED, cache lost | PROJECTED, cache kept | PROJECTED change, cache lost |");
    L.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const m of moves) {
      const change =
        m.measuredUsd !== null && m.projectedCacheLostUsd !== null && m.measuredUsd > 0
          ? `PROJECTED ${(((m.projectedCacheLostUsd - m.measuredUsd) / m.measuredUsd) * 100).toFixed(1)}%`
          : "n/a";
      L.push(`| ${m.move.from} → ${m.move.to} | ${pct(m.passRate)} | ${m.meanJudge === null ? "n/a" : m.meanJudge.toFixed(2)} | ${m.meanFieldMatch === null ? "n/a" : pct(m.meanFieldMatch)} | ${m.samples}${m.errors ? ` (${m.errors} errors)` : ""} | ${usd(m.measuredUsd)} | ${usd(m.projectedCacheLostUsd)} | ${usd(m.projectedCacheKeptUsd)} | ${change} |`);
    }
    L.push("");
    for (const m of moves) for (const n of m.notes) L.push(`- ${m.move.from} → ${m.move.to}: ${n}`);
    if (moves.some((m) => m.notes.length)) L.push("");
  }

  L.push("## 3. Assumptions and confidence");
  L.push("");
  const replayed = input.replay?.samples ?? 0;
  L.push(`- Replay: ${replayed} approved samples, candidates at temperature 0${input.replay?.judge ? `, judged by ${input.replay.judge} with rubric ${input.replay.rubricVersion}` : ", no LLM judge"}. Confidence in pass rates: ${confidence(replayed)}.`);
  const verified = [...new Set(rows.map((r) => r.priceVerifiedAt).filter(Boolean))].sort();
  L.push(`- Prices: list prices from config/price-sheet.json${verified.length ? `, checked ${verified.join(", ")}` : ""}. Negotiated discounts, credits and batch pricing are not modelled.`);
  L.push("- PROJECTED numbers reuse the measured token counts. A different model tokenizes differently and may answer at a different length, so real costs can move either way.");
  L.push("- Quality is only measured on the samples you approved. Categories not in the sample are unknown.");
  for (const w of input.usage.summary.warnings) L.push(`- Import note: ${w}`);
  L.push("");
  return L.join("\n");
}
