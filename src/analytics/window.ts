import { invalidRequest } from "../utils/errors.js";

/** Longest time span one analytics request may aggregate over. */
export const MAX_ANALYTICS_WINDOW_DAYS = 90;
/** Span used when the request gives no `since`. */
export const DEFAULT_ANALYTICS_WINDOW_DAYS = 30;

const DAY = 86_400_000;

/**
 * The [since, until) window of an analytics request, as ISO strings (postgres-js v4 binds
 * timestamps as strings here). Defaults: until = now (+1 min), since = until - 30 days.
 * A window longer than MAX_ANALYTICS_WINDOW_DAYS, or one that ends before it starts, is a
 * 400: an admin call must not scan an unbounded share of the telemetry tables.
 */
export function analyticsWindow(f: { since?: Date | undefined; until?: Date | undefined }, now = Date.now()): { since: string; until: string } {
  const until = f.until ?? new Date(now + 60_000);
  const since = f.since ?? new Date(until.getTime() - DEFAULT_ANALYTICS_WINDOW_DAYS * DAY);
  if (since.getTime() >= until.getTime()) throw invalidRequest("Invalid query: 'since' must be before 'until'.", "since");
  // The span is measured to the caller's `until`, or to now: the default minute of slack
  // past now must not turn "the last 90 days" into a window one minute too long.
  const spanEnd = f.until ? f.until.getTime() : now;
  if (spanEnd - since.getTime() > MAX_ANALYTICS_WINDOW_DAYS * DAY) {
    throw invalidRequest(`Invalid query: the window from 'since' to 'until' may span at most ${MAX_ANALYTICS_WINDOW_DAYS} days.`, "since");
  }
  return { since: since.toISOString(), until: until.toISOString() };
}

/**
 * A small time-bounded cache for aggregate analytics responses: repeat calls (dashboards
 * polling, several admins) within the TTL reuse the result instead of re-scanning. A
 * concurrent miss for the same key shares one computation. Bounded in entries.
 */
export class TtlCache<T> {
  private readonly entries = new Map<string, { at: number; value: Promise<T> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 100,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string, compute: () => Promise<T>): Promise<T> {
    const t = this.now();
    const hit = this.entries.get(key);
    if (hit && t - hit.at < this.ttlMs) return hit.value;
    const value = compute();
    this.entries.delete(key);
    this.entries.set(key, { at: t, value });
    // A failed computation is not cached.
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    return value;
  }
}

export type Dist = Array<{ key: string | null; count: number }>;

/** Rows of a GROUPING SETS query, one set per column, into a top-50 distribution per column. */
export function splitDistributions<C extends string>(rows: Array<Record<string, unknown>>, columns: readonly C[]): Record<C, Dist> {
  const out = Object.fromEntries(columns.map((c) => [c, [] as Dist])) as Record<C, Dist>;
  for (const r of rows) {
    const col = columns.find((c) => Number(r[`g_${c}`]) === 0);
    if (col) out[col].push({ key: (r[col] as string | null) ?? null, count: Number(r["count"]) });
  }
  for (const c of columns) {
    out[c].sort((a, b) => b.count - a.count || (a.key === b.key ? 0 : a.key === null ? 1 : b.key === null ? -1 : a.key < b.key ? -1 : 1));
    out[c] = out[c].slice(0, 50);
  }
  return out;
}

/** Aggregate responses are reused for this long. */
export const ANALYTICS_CACHE_TTL_MS = 30_000;
