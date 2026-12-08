/**
 * Least-recently-used cache.
 *
 * - get(k) returns the value (or undefined) and marks k as most recently used.
 * - peek(k) returns the value without changing recency.
 * - has(k) is true when k is stored, even if its value is undefined.
 * - set(k, v) stores v and marks k as most recently used. Updating an existing key never evicts.
 *   Adding a new key when the cache is full evicts the least recently used key.
 * - delete(k), size, keys() (least to most recently used).
 */
export class LRU {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity must be a positive integer");
    this.capacity = capacity;
    this.map = new Map();
  }

  get(k) {
    if (!this.map.has(k)) return undefined;
    const v = this.map.get(k);
    this.map.delete(k);
    this.map.set(k, v);
    return v;
  }

  peek(k) {
    return this.map.get(k);
  }

  has(k) {
    return this.map.has(k);
  }

  set(k, v) {
    if (this.map.has(k)) this.map.delete(k);
    else if (this.map.size >= this.capacity) this.map.delete(this.map.keys().next().value);
    this.map.set(k, v);
    return this;
  }

  delete(k) {
    return this.map.delete(k);
  }

  get size() {
    return this.map.size;
  }

  keys() {
    return [...this.map.keys()];
  }
}
