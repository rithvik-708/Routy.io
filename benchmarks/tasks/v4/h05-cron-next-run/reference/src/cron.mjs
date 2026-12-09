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
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function parseField(text, [lo, hi]) {
  if (text === "*") return null;
  const values = new Set();
  for (const item of text.split(",")) {
    const m = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (!m) throw new Error("invalid cron expression");
    let a = lo;
    let b = hi;
    if (!m[1]) {
      a = Number(m[2]);
      b = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? hi : a;
    }
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (a < lo || b > hi || a > b || step < 1) throw new Error("invalid cron expression");
    if (m[1] && m[4] === undefined) return null;
    for (let v = a; v <= b; v += step) values.add(v);
  }
  return values;
}

export function nextRun(expr, from) {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("invalid cron expression");
  const [min, hour, dom, mon, dow] = fields.map((f, i) => parseField(f, RANGES[i]));
  const start = Math.floor(Date.parse(from) / 60000) * 60000 + 60000;
  const limit = Date.parse(from) + 4 * 366 * 86_400_000;
  const dayMatches = (d) => {
    const okDom = dom === null || dom.has(d.getUTCDate());
    const okDow = dow === null || dow.has(d.getUTCDay());
    return dom !== null && dow !== null ? okDom || okDow : okDom && okDow;
  };
  for (let t = start; t <= limit; ) {
    const d = new Date(t);
    if (!(mon === null || mon.has(d.getUTCMonth() + 1)) || !dayMatches(d)) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
      continue;
    }
    if (!(hour === null || hour.has(d.getUTCHours()))) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1);
      continue;
    }
    if (min === null || min.has(d.getUTCMinutes())) return d.toISOString();
    t += 60000;
  }
  throw new Error("no match within 4 years");
}
