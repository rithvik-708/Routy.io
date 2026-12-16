import type { PriceSheet, PriceSheetEntry } from "../../config/price-sheet.js";
import { priceTokens } from "../../pricing/cost-calculator.js";
import type { BilledRow, UsageRow } from "./types.js";

/** Strip a dated snapshot suffix: gpt-4o-2024-08-06 → gpt-4o, claude-sonnet-4-5-20250929 → claude-sonnet-4-5. */
export function baseModelId(model: string): string {
  return model.replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-\d{8}$/, "");
}

/** The price-sheet entry for an export's model: exact id first, then without its date suffix. */
export function resolvePrice(sheet: PriceSheet, provider: string, model: string): PriceSheetEntry | undefined {
  return sheet.get(provider, model) ?? sheet.get(provider, baseModelId(model));
}

export type PriceStatus = "priced" | "priced_without_cache_prices" | "unpriced";

export interface ModelMonth {
  provider: string;
  model: string;
  /** YYYY-MM */
  month: string;
  requests: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  longCacheWriteTokens: number;
  outputTokens: number;
  /** Our cost at price-sheet list prices; null when the model is not in the sheet. */
  computedUsd: number | null;
  priceStatus: PriceStatus;
  priceRef: string | null;
  priceVerifiedAt: string | null;
  /** From the cost export; null when none was given. */
  billedUsd: number | null;
  /** (computed − billed) / billed × 100; null when either side is missing or billed is 0. */
  diffPct: number | null;
}

export interface ImportSummary {
  rows: ModelMonth[];
  warnings: string[];
}

const round = (n: number, d = 6) => Math.round(n * 10 ** d) / 10 ** d;

/**
 * Aggregate usage per provider, model and month, price it with the price sheet and put the
 * billed amount next to it. Long-lived cache writes (Anthropic 1-hour, OpenAI 12-hour) are priced
 * at the sheet's cache-write price, which is the short-cache price: a warning says so.
 */
export function summarize(usage: readonly UsageRow[], billed: readonly BilledRow[], sheet: PriceSheet, haveCosts: boolean): ImportSummary {
  const warnings: string[] = [];
  const groups = new Map<string, ModelMonth>();
  for (const u of usage) {
    const month = u.day.slice(0, 7);
    const key = `${u.provider}|${u.model}|${month}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        provider: u.provider,
        model: u.model,
        month,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        longCacheWriteTokens: 0,
        outputTokens: 0,
        computedUsd: null,
        priceStatus: "unpriced",
        priceRef: null,
        priceVerifiedAt: null,
        billedUsd: null,
        diffPct: null,
      };
      groups.set(key, g);
    }
    g.requests = g.requests === null || u.requests === null ? null : g.requests + u.requests;
    g.inputTokens += u.inputTokens;
    g.cacheReadTokens += u.cacheReadTokens;
    g.cacheWriteTokens += u.cacheWriteTokens;
    g.longCacheWriteTokens += u.longCacheWriteTokens;
    g.outputTokens += u.outputTokens;
  }
  const billedByKey = new Map<string, number>();
  for (const b of billed) {
    const key = `${b.provider}|${b.model}|${b.day.slice(0, 7)}`;
    billedByKey.set(key, (billedByKey.get(key) ?? 0) + b.usd);
  }
  const unpriced = new Set<string>();
  for (const [key, g] of groups) {
    const entry = resolvePrice(sheet, g.provider, g.model);
    if (entry) {
      const { usd, cachePriced } = priceTokens(
        { inputTokens: g.inputTokens, outputTokens: g.outputTokens, cachedInputTokens: g.cacheReadTokens, cacheWriteInputTokens: g.cacheWriteTokens },
        entry.pricing,
      );
      g.computedUsd = round(usd);
      g.priceStatus = cachePriced ? "priced" : "priced_without_cache_prices";
      g.priceRef = `${entry.provider}:${entry.model}`;
      g.priceVerifiedAt = entry.pricing.verifiedAt;
    } else unpriced.add(`${g.provider}:${g.model}`);
    if (haveCosts) {
      g.billedUsd = round(billedByKey.get(key) ?? 0);
      billedByKey.delete(key);
      if (g.computedUsd !== null && g.billedUsd > 0) g.diffPct = round(((g.computedUsd - g.billedUsd) / g.billedUsd) * 100, 2);
    }
    if (g.longCacheWriteTokens > 0) {
      warnings.push(`${g.provider}:${g.model} ${g.month}: ${g.longCacheWriteTokens} long-lived cache-write tokens priced at the short-cache write price (the provider charges more for them).`);
    }
  }
  for (const m of unpriced) warnings.push(`${m}: not in the price sheet, so no computed cost. Add it to config/price-sheet.json with its source.`);
  for (const [key, usd] of billedByKey) {
    if (usd !== 0) warnings.push(`Billed ${round(usd, 2)} USD for ${key.replaceAll("|", " ")} has no matching usage row (e.g. non-token costs).`);
  }
  const rows = [...groups.values()].sort((a, b) => a.month.localeCompare(b.month) || (b.computedUsd ?? 0) - (a.computedUsd ?? 0) || a.model.localeCompare(b.model));
  return { rows, warnings };
}
