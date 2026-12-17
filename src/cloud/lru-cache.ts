/**
 * A small LRU cache whose entries expire. Each entry carries its own TTL, so positive and
 * negative results can live side by side with different lifetimes. A Map keeps insertion
 * order, which is the recency order here: a hit moves the entry to the end.
 */
export class TtlLruCache<K, V> {
  readonly #entries = new Map<K, { value: V; expiresAt: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("maxEntries must be a positive integer");
  }

  /** The live value, or undefined when absent or expired. An expired entry stays for getStale until evicted or replaced. */
  get(key: K): V | undefined {
    const e = this.#entries.get(key);
    if (!e || e.expiresAt <= this.now()) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, e);
    return e.value;
  }

  /** The value even if it has expired (not refreshed): a fallback when the source is down. */
  getStale(key: K): V | undefined {
    return this.#entries.get(key)?.value;
  }

  set(key: K, value: V, ttlMs: number): void {
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt: this.now() + ttlMs });
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value as K;
      this.#entries.delete(oldest);
    }
  }

  delete(key: K): boolean {
    return this.#entries.delete(key);
  }

  /** Drop every entry whose value matches (e.g. all keys of one project). Returns how many. */
  deleteWhere(match: (value: V, key: K) => boolean): number {
    let n = 0;
    for (const [k, e] of this.#entries) {
      if (match(e.value, k)) {
        this.#entries.delete(k);
        n++;
      }
    }
    return n;
  }

  clear(): void {
    this.#entries.clear();
  }

  get size(): number {
    return this.#entries.size;
  }
}
