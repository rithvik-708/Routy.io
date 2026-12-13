/** Per-key sliding-window rate limiter (see README.md). */
export function createLimiter(options = {}) {
  const { limit, windowMs, now = Date.now } = options;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be an integer >= 1");
  if (!Number.isInteger(windowMs) || windowMs < 1) throw new RangeError("windowMs must be an integer >= 1");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  /** key -> ascending hit times that may still count */
  const hits = new Map();

  const checkKey = (key) => {
    if (typeof key !== "string" || key === "") throw new TypeError("key must be a non-empty string");
  };
  /** The key's hits that still count at time t (expired ones dropped, empty keys forgotten). */
  const live = (key, t) => {
    const list = hits.get(key);
    if (!list) return [];
    while (list.length > 0 && t - list[0] >= windowMs) list.shift();
    if (list.length === 0) hits.delete(key);
    return list;
  };

  return {
    tryAcquire(key) {
      checkKey(key);
      const t = now();
      const list = live(key, t);
      if (list.length >= limit) return false;
      if (list.length === 0) hits.set(key, list);
      list.push(t);
      return true;
    },
    remaining(key) {
      checkKey(key);
      return limit - live(key, now()).length;
    },
    retryAfter(key) {
      checkKey(key);
      const t = now();
      const list = live(key, t);
      return list.length < limit ? 0 : list[0] + windowMs - t;
    },
    reset(key) {
      if (key === undefined) hits.clear();
      else hits.delete(key);
    },
    size() {
      const t = now();
      for (const key of [...hits.keys()]) live(key, t);
      return hits.size;
    },
  };
}
