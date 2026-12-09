/**
 * Next run time of a 5-field cron expression, in UTC.
 *
 * nextRun(expr, from): expr is "minute hour day-of-month month day-of-week"; from is an ISO timestamp.
 * Returns the ISO string (Date.prototype.toISOString) of the first whole minute strictly after `from` that
 * matches.
 * - Ranges: minute 0-59, hour 0-23, day-of-month 1-31, month 1-12, day-of-week 0-6 (0 = Sunday).
 * - Each field is "*" or a comma-separated list of items; an item is "n", "a-b" (a <= b), "*\/s" or "a-b/s"
 *   (every s-th value from a, s >= 1).
 * - If both day-of-month and day-of-week are restricted (neither is "*"), a day matches when EITHER matches.
 *   If one of them is "*", only the other one restricts days.
 * - Anything else (wrong field count, out-of-range values, a > b, s < 1, garbage): throw
 *   Error("invalid cron expression").
 * - If nothing matches within 4 years after `from`, throw Error("no match within 4 years").
 */
export function nextRun(expr, from) {
  throw new Error("not implemented");
}
