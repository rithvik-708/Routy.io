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
export function createLimiter({ capacity, refillPerSec, now = Date.now } = {}) {
  if (!Number.isInteger(capacity) || capacity < 1 || !(typeof refillPerSec === "number" && refillPerSec > 0)) {
    throw new RangeError("invalid limiter options");
  }
  let tokens = capacity;
  let last = now();
  const refill = () => {
    const t = now();
    if (t > last) {
      tokens = Math.min(capacity, tokens + ((t - last) / 1000) * refillPerSec);
      last = t;
    }
  };
  return {
    tryRemove(n = 1) {
      if (!Number.isInteger(n) || n < 1) throw new RangeError("invalid token count");
      refill();
      if (tokens + 1e-9 < n) return false;
      tokens -= n;
      return true;
    },
    available() {
      refill();
      return Math.floor(tokens + 1e-9);
    },
  };
}
