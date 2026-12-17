/** Daily request limits per project (contract C10). */

export type LimitState = "ok" | "warning" | "exceeded" | "blocked";
/** The states recorded the first time a project enters them on a day (`project_limit_events.kind`). */
export type LimitEvent = Exclude<LimitState, "ok">;

/** A project over this many times its limit is blocked. */
export const BLOCK_FACTOR = 10;

/**
 * The state of a project's `n`-th request of the day (1-based) under the effective limit `limit`
 * (null = none): ok up to 80% of the limit, warning up to the limit, exceeded up to 10 times it,
 * blocked beyond. Integer arithmetic: 0.8 × limit is not exact in floating point.
 */
export function limitState(n: number, limit: number | null): LimitState {
  if (limit === null || 10 * n <= 8 * limit) return "ok";
  if (n <= limit) return "warning";
  return n <= BLOCK_FACTOR * limit ? "exceeded" : "blocked";
}

/** Requests over the limit are served but not analysed; blocked ones are not served. */
export const isAnalysed = (state: LimitState): boolean => state === "ok" || state === "warning";
