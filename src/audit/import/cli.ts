/**
 * pnpm audit:import: read provider usage (and optionally cost) exports, price the usage with the
 * price sheet and write the audit's usage tables. Everything stays on this machine.
 *
 *   pnpm audit:import --out audit-data \
 *     [--openai-usage usage.json] [--openai-costs costs.json] \
 *     [--anthropic-usage usage.json] [--anthropic-costs costs.json] [--price-sheet config/price-sheet.json]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadPriceSheet } from "../../config/price-sheet.js";
import { toCsv } from "../csv.js";
import { parseAnthropicCosts, parseAnthropicUsage } from "./anthropic.js";
import { parseOpenAICosts, parseOpenAIUsage } from "./openai.js";
import { summarize } from "./summarize.js";
import type { BilledRow, UsageRow } from "./types.js";

export interface ImportOptions {
  out: string;
  openaiUsage?: string | undefined;
  openaiCosts?: string | undefined;
  anthropicUsage?: string | undefined;
  anthropicCosts?: string | undefined;
  priceSheet?: string | undefined;
}

const readJson = (p: string): unknown => JSON.parse(readFileSync(resolve(p), "utf8"));

export function runImport(o: ImportOptions): { usageRows: number; summaryRows: number; warnings: string[]; outDir: string } {
  if (!o.openaiUsage && !o.anthropicUsage) throw new Error("give at least one of --openai-usage or --anthropic-usage");
  const usage: UsageRow[] = [];
  const billed: BilledRow[] = [];
  if (o.openaiUsage) usage.push(...parseOpenAIUsage(readJson(o.openaiUsage)));
  if (o.anthropicUsage) usage.push(...parseAnthropicUsage(readJson(o.anthropicUsage)));
  if (o.openaiCosts) billed.push(...parseOpenAICosts(readJson(o.openaiCosts)));
  if (o.anthropicCosts) billed.push(...parseAnthropicCosts(readJson(o.anthropicCosts)));
  const haveCosts = Boolean(o.openaiCosts || o.anthropicCosts);
  const sheet = loadPriceSheet(o.priceSheet ?? "config/price-sheet.json");
  const summary = summarize(usage, billed, sheet, haveCosts);

  const outDir = resolve(o.out);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "usage-daily.csv"),
    toCsv(
      ["day", "provider", "model", "requests", "input_tokens", "cache_read_tokens", "cache_write_tokens", "long_cache_write_tokens", "output_tokens"],
      usage
        .slice()
        .sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model))
        .map((u) => [u.day, u.provider, u.model, u.requests, u.inputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.longCacheWriteTokens, u.outputTokens]),
    ),
  );
  writeFileSync(
    join(outDir, "usage-by-model-month.csv"),
    toCsv(
      ["month", "provider", "model", "requests", "input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "computed_usd", "price_status", "price_ref", "price_verified_at", "billed_usd", "diff_pct"],
      summary.rows.map((r) => [r.month, r.provider, r.model, r.requests, r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.outputTokens, r.computedUsd, r.priceStatus, r.priceRef, r.priceVerifiedAt, r.billedUsd, r.diffPct]),
    ),
  );
  // The machine-readable form the report generator reads.
  writeFileSync(join(outDir, "usage.json"), JSON.stringify({ kind: "routy.audit.usage.v1", haveCosts, usage, summary }, null, 2) + "\n");
  return { usageRows: usage.length, summaryRows: summary.rows.length, warnings: summary.warnings, outDir };
}

function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: "audit-data" },
      "openai-usage": { type: "string" },
      "openai-costs": { type: "string" },
      "anthropic-usage": { type: "string" },
      "anthropic-costs": { type: "string" },
      "price-sheet": { type: "string" },
    },
  });
  const r = runImport({
    out: values.out!,
    openaiUsage: values["openai-usage"],
    openaiCosts: values["openai-costs"],
    anthropicUsage: values["anthropic-usage"],
    anthropicCosts: values["anthropic-costs"],
    priceSheet: values["price-sheet"],
  });
  console.log(`audit:import: ${r.usageRows} daily rows, ${r.summaryRows} model-month rows → ${r.outDir}`);
  for (const w of r.warnings) console.log(`  warning: ${w}`);
}

if (process.argv[1] && /audit[\\/]import[\\/]cli\.(ts|js)$/.test(process.argv[1])) {
  try {
    main();
  } catch (err) {
    console.error(`audit:import: ${(err as Error).message}`);
    process.exit(1);
  }
}
