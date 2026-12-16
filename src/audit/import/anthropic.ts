import { ExportFormatError, num, pagesOf, type BilledRow, type ExportFile, type UsageRow } from "./types.js";

const dayOf = (s: unknown): string => {
  if (typeof s !== "string" || Number.isNaN(Date.parse(s))) throw new ExportFormatError("Anthropic export: bucket starting_at must be an RFC 3339 time");
  return new Date(s).toISOString().slice(0, 10);
};

/**
 * Anthropic messages usage report (GET /v1/organizations/usage_report/messages, group_by[]=model).
 * Anthropic counts input without cache reads and writes; they are added here, so inputTokens
 * means the same thing for every provider.
 */
export function parseAnthropicUsage(file: ExportFile): UsageRow[] {
  const rows: UsageRow[] = [];
  for (const page of pagesOf(file, "Anthropic usage export")) {
    for (const bucket of page.data as Array<Record<string, unknown>>) {
      const day = dayOf(bucket["starting_at"]);
      for (const r of (bucket["results"] as Array<Record<string, unknown>> | undefined) ?? []) {
        const cc = (r["cache_creation"] as Record<string, unknown> | undefined) ?? {};
        const w5 = num(cc["ephemeral_5m_input_tokens"]);
        const w1h = num(cc["ephemeral_1h_input_tokens"]);
        const read = num(r["cache_read_input_tokens"]);
        rows.push({
          day,
          provider: "anthropic",
          model: typeof r["model"] === "string" ? r["model"] : "(all models: export not grouped by model)",
          requests: null,
          inputTokens: num(r["uncached_input_tokens"]) + read + w5 + w1h,
          cacheReadTokens: read,
          cacheWriteTokens: w5 + w1h,
          longCacheWriteTokens: w1h,
          outputTokens: num(r["output_tokens"]),
        });
      }
    }
  }
  return rows;
}

/**
 * Anthropic cost report (GET /v1/organizations/cost_report). `amount` is a decimal string in the
 * lowest currency unit (cents): "123.45" is $1.23.
 */
export function parseAnthropicCosts(file: ExportFile): BilledRow[] {
  const rows: BilledRow[] = [];
  for (const page of pagesOf(file, "Anthropic cost export")) {
    for (const bucket of page.data as Array<Record<string, unknown>>) {
      const day = dayOf(bucket["starting_at"]);
      for (const r of (bucket["results"] as Array<Record<string, unknown>> | undefined) ?? []) {
        const currency = String(r["currency"] ?? "USD").toUpperCase();
        if (currency !== "USD") throw new ExportFormatError(`Anthropic cost export: currency '${currency}' is not supported (USD only)`);
        const cents = Number(r["amount"]);
        if (!Number.isFinite(cents)) throw new ExportFormatError("Anthropic cost export: amount must be a decimal string (cents)");
        const model = typeof r["model"] === "string" ? r["model"] : "(non-token costs)";
        rows.push({ day, provider: "anthropic", model, usd: cents / 100 });
      }
    }
  }
  return rows;
}
