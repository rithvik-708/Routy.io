/**
 * Token-bucket rate limiter.
 *
 * createLimiter({ capacity, refillPerSec, now = Date.now }):
 *   - capacity: integer >= 1; refillPerSec: number > 0. Otherwise throw RangeError("invalid limiter options").
 *   - The bucket starts full. Tokens refill continuously at refillPerSec (fractions count) up to capacity,
 *     based on now() in milliseconds.
 * Returns { tryRemove(n = 1), available() }:
 *   - tryRemove(n): n must be an integer >= 1 (otherwise RangeError("invalid token count")). If at least n
 *     tokens are available, remove them and return true; otherwise remove nothing and return false.
 *   - available(): the current number of whole tokens (Math.floor).
 * A clock that goes backwards adds nothing: refilling resumes only once now() passes the latest time seen.
 */
export function createLimiter(options) {
  throw new Error("not implemented");
}
