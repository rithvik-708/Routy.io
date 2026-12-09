/**
 * Delay before retry number `attempt` (1 = first retry), in milliseconds.
 *
 * options: { baseMs = 100, maxMs = 10000, random = Math.random, retryAfter, now = Date.now }
 * - attempt must be an integer >= 1, otherwise throw RangeError("attempt must be a positive integer").
 * - Exponential ceiling: min(maxMs, baseMs * 2^(attempt - 1)).
 * - Full jitter: Math.floor(random() * (ceiling + 1)), so the result is in 0..ceiling.
 * - retryAfter (an HTTP Retry-After header value, or undefined):
 *     - digits only: that many seconds;
 *     - an HTTP date in IMF-fixdate form, e.g. "Thu, 01 Jan 2026 00:00:04 GMT" (exactly: a 3-letter day,
 *       ", ", 2-digit day, month name, 4-digit year, hh:mm:ss, " GMT"): the time from now() until then,
 *       at least 0;
 *     - anything else is ignored.
 *   When retryAfter is valid the result is min(maxMs, max(jittered delay, retryAfter in ms)).
 */
export function retryDelay(attempt, options = {}) {
  throw new Error("not implemented");
}
