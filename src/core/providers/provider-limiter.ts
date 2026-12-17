/**
 * Per-provider admission control in front of upstream calls: a token bucket for the
 * request rate and a cap on calls in flight. A request that cannot start right away
 * waits in a FIFO queue; past `queueTimeoutMs` (or when the queue is full) it is refused
 * with a LimiterRejected, which the provider turns into a 429 with Retry-After instead of
 * forwarding a burst that the upstream would answer with 429s.
 *
 * A slot is held for the whole call (a stream holds it until the stream ends), so
 * `maxConcurrent` bounds what the upstream key carries at once.
 */

export interface ProviderLimits {
  /** Calls in flight at once; 0 = unlimited. */
  maxConcurrent: number;
  /** Calls started per minute; 0 = unlimited. */
  requestsPerMinute: number;
  /** Longest wait in the queue before the request is refused. */
  queueTimeoutMs: number;
  /** Requests allowed to wait at once (beyond it, refused immediately). */
  maxQueued?: number;
  /**
   * Hold calls back for an upstream 429's Retry-After even with no rate or concurrency cap
   * (Routy Cloud: each tenant credential is unlimited but honours its own 429s).
   */
  holdOnRateLimit?: boolean;
}

export class LimiterRejected extends Error {
  constructor(
    readonly reason: "queue_timeout" | "queue_full",
    /** Suggested wait before retrying, in whole seconds (>= 1). */
    readonly retryAfterSeconds: number,
  ) {
    super(reason === "queue_full" ? "provider request queue is full" : "provider request queue wait exceeded");
    this.name = "LimiterRejected";
  }
}

interface Waiter {
  grant: (release: () => void) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

const DEFAULT_MAX_QUEUED = 256;

export class ProviderLimiter {
  private inFlight = 0;
  private tokens: number;
  private lastRefill: number;
  /** No new call starts before this time (an upstream key-wide 429's Retry-After). */
  private blockedUntil = 0;
  /** Per model: no new call to it before this time (an upstream per-model 429's Retry-After). */
  private readonly modelBlockedUntil = new Map<string, number>();
  private readonly queue: Waiter[] = [];
  private wakeTimer: NodeJS.Timeout | null = null;
  private readonly capacity: number;

  constructor(
    private readonly limits: ProviderLimits,
    private readonly now: () => number = Date.now,
  ) {
    // Burst allowance: a quarter of a minute's budget, at least one request.
    this.capacity = limits.requestsPerMinute > 0 ? Math.max(1, Math.ceil(limits.requestsPerMinute / 4)) : Number.POSITIVE_INFINITY;
    this.tokens = this.capacity;
    this.lastRefill = this.now();
  }

  get enabled(): boolean {
    return this.limits.maxConcurrent > 0 || this.limits.requestsPerMinute > 0 || this.limits.holdOnRateLimit === true;
  }

  stats(): { inFlight: number; queued: number } {
    return { inFlight: this.inFlight, queued: this.queue.length };
  }

  /** Wait for a slot. Resolves with the release function; rejects with LimiterRejected or the signal's reason. */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.queue.length === 0 && this.canStart()) return Promise.resolve(this.start());
    const maxQueued = this.limits.maxQueued ?? DEFAULT_MAX_QUEUED;
    if (this.queue.length >= maxQueued) return Promise.reject(new LimiterRejected("queue_full", this.retryAfterHint()));

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        grant: (release) => {
          waiter.cleanup();
          resolve(release);
        },
        reject: (err) => {
          waiter.cleanup();
          reject(err);
        },
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const remove = () => {
        const i = this.queue.indexOf(waiter);
        if (i !== -1) this.queue.splice(i, 1);
      };
      const timer = setTimeout(() => {
        remove();
        waiter.reject(new LimiterRejected("queue_timeout", this.retryAfterHint()));
        this.pump();
      }, this.limits.queueTimeoutMs);
      const onAbort = () => {
        remove();
        waiter.reject(signal!.reason);
        this.pump();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      this.schedule();
    });
  }

  /**
   * The upstream answered 429: hold new calls back for its Retry-After (bounded). With a
   * model id the 429 limited only that model: only calls to it are held (see modelHoldSeconds),
   * and every other model of the provider keeps starting as usual.
   */
  noteRateLimited(retryAfterSeconds: number | null, modelId?: string): void {
    if (!this.enabled || retryAfterSeconds === null) return;
    const until = this.now() + Math.min(retryAfterSeconds, 60) * 1000;
    if (modelId === undefined) {
      if (until > this.blockedUntil) this.blockedUntil = until;
    } else if (until > (this.modelBlockedUntil.get(modelId) ?? 0)) {
      this.modelBlockedUntil.set(modelId, until);
    }
  }

  /**
   * Whole seconds (>= 1) until a per-model 429 hold on this model ends; 0 when it is not
   * held. A held model is refused at once rather than queued, so routing can fall back to
   * a sibling instead of waiting.
   */
  modelHoldSeconds(modelId: string): number {
    const until = this.modelBlockedUntil.get(modelId);
    if (until === undefined) return 0;
    const ms = until - this.now();
    if (ms <= 0) {
      this.modelBlockedUntil.delete(modelId);
      return 0;
    }
    return Math.max(1, Math.ceil(ms / 1000));
  }

  private refill(): void {
    if (this.limits.requestsPerMinute <= 0) return;
    const now = this.now();
    const elapsed = now - this.lastRefill;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed * this.limits.requestsPerMinute) / 60_000);
    this.lastRefill = now;
  }

  private canStart(): boolean {
    if (this.now() < this.blockedUntil) return false;
    if (this.limits.maxConcurrent > 0 && this.inFlight >= this.limits.maxConcurrent) return false;
    this.refill();
    return this.limits.requestsPerMinute <= 0 || this.tokens >= 1;
  }

  private start(): () => void {
    this.inFlight++;
    if (this.limits.requestsPerMinute > 0) this.tokens -= 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight--;
      this.pump();
    };
  }

  private pump(): void {
    while (this.queue.length > 0 && this.canStart()) this.queue.shift()!.grant(this.start());
    this.schedule();
  }

  /** Wake up when the next token arrives or the 429 hold ends (a release also pumps). */
  private schedule(): void {
    if (this.wakeTimer || this.queue.length === 0) return;
    const now = this.now();
    let wait = 0;
    if (now < this.blockedUntil) wait = this.blockedUntil - now;
    if (this.limits.requestsPerMinute > 0 && this.tokens < 1) {
      wait = Math.max(wait, Math.ceil(((1 - this.tokens) * 60_000) / this.limits.requestsPerMinute));
    }
    if (wait <= 0) return; // only a release can unblock (concurrency cap)
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.pump();
    }, wait);
    this.wakeTimer.unref();
  }

  /** Rough time until a queued request would start: whole seconds, at least 1. */
  private retryAfterHint(): number {
    const now = this.now();
    let ms = Math.max(0, this.blockedUntil - now);
    if (this.limits.requestsPerMinute > 0) {
      const needed = this.queue.length + 1 - Math.floor(this.tokens);
      if (needed > 0) ms = Math.max(ms, (needed * 60_000) / this.limits.requestsPerMinute);
    }
    return Math.max(1, Math.ceil(ms / 1000));
  }
}
