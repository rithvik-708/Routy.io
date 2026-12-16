import { ExportFormatError, num, pagesOf, type BilledRow, type ExportFile, type UsageRow } from "./types.js";

const dayOfUnix = (s: unknown): string => {
  if (typeof s !== "number") throw new ExportFormatError("OpenAI export: bucket start_time must be Unix seconds");
  return new Date(s * 1000).toISOString().slice(0, 10);
};

/**
 * OpenAI Usage API, completions (GET /v1/organization/usage/completions, group_by=model).
 * `input_tokens` already includes cached and cache-write tokens.
 */
export function parseOpenAIUsage(file: ExportFile): UsageRow[] {
  const rows: UsageRow[] = [];
  for (const page of pagesOf(file, "OpenAI usage export")) {
    for (const bucket of page.data as Array<Record<string, unknown>>) {
      const day = dayOfUnix(bucket["start_time"]);
      for (const r of (bucket["results"] as Array<Record<string, unknown>> | undefined) ?? []) {
        const w30 = num(r["input_cache_write_30m_tokens"]);
        const w12 = num(r["input_cache_write_12h_tokens"]);
        const writes = r["input_cache_write_tokens"] !== undefined ? num(r["input_cache_write_tokens"]) : w30 + w12;
        rows.push({
          day,
          provider: "openai",
          model: typeof r["model"] === "string" ? r["model"] : "(all models: export not grouped by model)",
          requests: typeof r["num_model_requests"] === "number" ? r["num_model_requests"] : null,
          inputTokens: num(r["input_tokens"]),
          cacheReadTokens: num(r["input_cached_tokens"]),
          cacheWriteTokens: writes,
          longCacheWriteTokens: w12,
          outputTokens: num(r["output_tokens"]),
        });
      }
    }
  }
  return rows;
}

/**
 * OpenAI Costs API (GET /v1/organization/costs, group_by=line_item). The model comes from the
 * result's `model`, else from the line item ("gpt-4o-2024-08-06, input" → "gpt-4o-2024-08-06").
 */
export function parseOpenAICosts(file: ExportFile): BilledRow[] {
  const rows: BilledRow[] = [];
  for (const page of pagesOf(file, "OpenAI costs export")) {
    for (const bucket of page.data as Array<Record<string, unknown>>) {
      const day = dayOfUnix(bucket["start_time"]);
      for (const r of (bucket["results"] as Array<Record<string, unknown>> | undefined) ?? []) {
        const amount = r["amount"] as { value?: unknown; currency?: unknown } | undefined;
        if (!amount) continue;
        const currency = String(amount.currency ?? "usd").toLowerCase();
        if (currency !== "usd") throw new ExportFormatError(`OpenAI costs export: currency '${currency}' is not supported (USD only)`);
        const lineItem = typeof r["line_item"] === "string" ? r["line_item"] : null;
        const model = typeof r["model"] === "string" ? r["model"] : lineItem ? lineItem.split(",")[0]!.trim() : "(unattributed)";
        rows.push({ day, provider: "openai", model, usd: num(amount.value) });
      }
    }
  }
  return rows;
}
