/**
 * Dates of a recurring event, as "YYYY-MM-DD" strings (all dates are UTC calendar days).
 *
 * occurrences(start, { every, count, until, skipWeekends = false })
 * - start: "YYYY-MM-DD". every: "day", "week" (7 days) or a whole number of days >= 1.
 * - Scheduled dates are start, start + every, start + 2*every, ...
 * - At least one of count and until is required (otherwise throw Error("count or until required")).
 *   count: the number of dates to return. until: "YYYY-MM-DD", inclusive; scheduling stops at the first
 *   scheduled date after it. When both are given, whichever ends first wins.
 * - skipWeekends: a scheduled date on a Saturday or Sunday is moved to the following Monday. Moving a date
 *   does not shift the dates after it. If a moved date equals the date returned just before it, it is
 *   returned only once. `until` applies to scheduled dates, before moving.
 */
const DAY = 86_400_000;
const parse = (s) => Date.parse(`${s}T00:00:00Z`);
const fmt = (t) => new Date(t).toISOString().slice(0, 10);

export function occurrences(start, { every, count, until, skipWeekends = false } = {}) {
  if (count === undefined && until === undefined) throw new Error("count or until required");
  const step = (every === "day" ? 1 : every === "week" ? 7 : every) * DAY;
  const end = until === undefined ? Infinity : parse(until);
  const out = [];
  for (let t = parse(start); t < end; t += step) {
    if (count !== undefined && out.length >= count - 1) break;
    const dow = new Date(t).getUTCDay();
    if (skipWeekends && (dow === 0 || dow === 6)) continue;
    out.push(fmt(t));
  }
  return out;
}
