/** One row of the audit's usage table: one provider, model and day. */
export interface UsageRow {
  /** UTC day, YYYY-MM-DD (start of the export bucket). */
  day: string;
  provider: "openai" | "anthropic";
  /** Model id as the export writes it (may be a dated snapshot, e.g. gpt-4o-2024-08-06). */
  model: string;
  /** Requests, when the export reports them (Anthropic's usage report does not). */
  requests: number | null;
  /** Every input token, cache reads and cache writes included (TokenUsage semantics). */
  inputTokens: number;
  cacheReadTokens: number;
  /** All cache writes (Anthropic 5-minute + 1-hour; OpenAI 30-minute + 12-hour). */
  cacheWriteTokens: number;
  /** Of cacheWriteTokens, the long-lived writes (Anthropic 1-hour, OpenAI 12-hour). */
  longCacheWriteTokens: number;
  outputTokens: number;
}

/** Billed amount from a cost export, per provider, model and day. */
export interface BilledRow {
  day: string;
  provider: "openai" | "anthropic";
  model: string;
  usd: number;
}

/** A provider export page or a list of pages, as saved from the API. */
export type ExportFile = unknown;

export class ExportFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportFormatError";
  }
}

/** Accept one page ({data: [...]}) or an array of pages, as saved from a paginated API. */
export function pagesOf(file: ExportFile, what: string): Array<{ data: unknown[] }> {
  const pages = Array.isArray(file) ? file : [file];
  for (const p of pages) {
    if (!p || typeof p !== "object" || !Array.isArray((p as { data?: unknown }).data)) {
      throw new ExportFormatError(`${what}: expected a page object with a "data" array (or an array of such pages)`);
    }
  }
  return pages as Array<{ data: unknown[] }>;
}

export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
