import type { ProviderErrorKind } from "../../utils/errors.js";
import type { ProviderHealthStatus } from "./provider.interface.js";

export interface ProviderHealthSnapshot {
  providerId: string;
  status: ProviderHealthStatus;
  consecutiveFailures: number;
  totalSuccesses: number;
  totalFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastErrorKind: ProviderErrorKind | null;
  /** Share of failures among the last few calls; null until there are enough of them. */
  recentFailureRate: number | null;
  /**
   * Times in a row the target was marked down without a success in between: 1 on the
   * first trip, +1 for each failed half-open probe. Lengthens the cooldown.
   */
  trips: number;
  /** A half-open probe request is in flight (no other request may probe meanwhile). */
  probeInFlight: boolean;
}

/**
 * Failures that say something about the provider (not about the client's request).
 * rate_limit is not one: a 429 is backpressure on the API key, not a broken model.
 */
const HEALTH_RELEVANT: ReadonlySet<ProviderErrorKind> = new Set([
  "auth",
  "timeout",
  "unavailable",
  "bad_response",
  "network",
]);

/** Outcomes kept per target for the windowed failure rate. */
const RECENT_WINDOW = 10;
/** Outcomes needed before the windowed failure rate counts. */
const RECENT_MIN = 6;
/** Windowed failure rate at which a target is down (after a failure) or degraded (after a success). */
const RECENT_FAILURE_LIMIT = 0.5;

type State = Omit<ProviderHealthSnapshot, "recentFailureRate" | "probeInFlight"> & {
  recent: boolean[];
  /** When the current half-open probe was claimed (ms), or null. */
  probeClaimedAt: number | null;
  probeTtlMs: number;
};

/** What routing needs from a health tracker. Routy Cloud passes a view keyed by credential. */
export type HealthView = Pick<ProviderHealthTracker, "get" | "claimProbe" | "releaseProbe">;

/** A view of `tracker` in which routing's ids are translated to the tracker's own keys. */
export const keyedHealthView = (tracker: ProviderHealthTracker, keyOf: (id: string) => string): HealthView => ({
  get: (id) => tracker.get(keyOf(id)),
  claimProbe: (id, ttlMs) => tracker.claimProbe(keyOf(id), ttlMs),
  releaseProbe: (id) => tracker.releaseProbe(keyOf(id)),
});

/**
 * Passive provider health derived from live traffic. No background polling.
 *   down:     >= downThreshold consecutive failures, or at least half of the last
 *             RECENT_WINDOW calls failed (a model failing every other request is down too);
 *   degraded: 1-2 consecutive failures, or a success while the recent failure rate is
 *             still at the limit;
 *   healthy:  otherwise.
 *
 * Recovery: routing excludes a down model during a cooldown, then lets ONE probe request
 * through at a time (claimProbe). A failed probe adds a trip, which lengthens the next
 * cooldown; a success clears the trips.
 */
export class ProviderHealthTracker {
  private readonly state = new Map<string, State>();

  constructor(
    private readonly downThreshold = 3,
    private readonly now: () => number = Date.now,
    /**
     * Targets remembered at most; beyond it the oldest are forgotten (healthy again). Routy
     * Cloud sets it: its keys contain model names clients choose.
     */
    private readonly maxTargets = Infinity,
  ) {}

  register(providerId: string): void {
    if (!this.state.has(providerId)) {
      if (this.state.size >= this.maxTargets) this.state.delete(this.state.keys().next().value!);
      this.state.set(providerId, {
        providerId,
        status: "unknown",
        consecutiveFailures: 0,
        totalSuccesses: 0,
        totalFailures: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorKind: null,
        trips: 0,
        recent: [],
        probeClaimedAt: null,
        probeTtlMs: 0,
      });
    }
  }

  recordSuccess(providerId: string): void {
    this.register(providerId);
    const s = this.state.get(providerId)!;
    s.consecutiveFailures = 0;
    s.totalSuccesses += 1;
    s.lastSuccessAt = new Date(this.now()).toISOString();
    pushOutcome(s, false);
    const rate = failureRate(s);
    s.status = rate !== null && rate >= RECENT_FAILURE_LIMIT ? "degraded" : "healthy";
    s.trips = 0;
    s.probeClaimedAt = null;
  }

  recordFailure(providerId: string, kind: ProviderErrorKind): void {
    if (!HEALTH_RELEVANT.has(kind)) return;
    this.register(providerId);
    const s = this.state.get(providerId)!;
    const wasDown = s.status === "down";
    const probing = this.probeActive(s);
    s.consecutiveFailures += 1;
    s.totalFailures += 1;
    s.lastFailureAt = new Date(this.now()).toISOString();
    s.lastErrorKind = kind;
    s.probeClaimedAt = null;
    pushOutcome(s, true);
    const rate = failureRate(s);
    s.status = s.consecutiveFailures >= this.downThreshold || (rate !== null && rate >= RECENT_FAILURE_LIMIT) ? "down" : "degraded";
    // A request already in flight when the model went down is not a probe: only a failed
    // probe lengthens the cooldown.
    if (s.status === "down" && !wasDown) s.trips = 1;
    else if (s.status === "down" && probing) s.trips += 1;
  }

  /**
   * Claim the half-open probe of a down target. True when no other probe is in flight
   * (a claim not resolved by a recorded outcome within ttlMs lapses).
   */
  claimProbe(providerId: string, ttlMs: number): boolean {
    const s = this.state.get(providerId);
    if (!s) return true;
    if (this.probeActive(s)) return false;
    s.probeClaimedAt = this.now();
    s.probeTtlMs = ttlMs;
    return true;
  }

  /** Give back a probe claim that was not used (the model was not tried after all). */
  releaseProbe(providerId: string): void {
    const s = this.state.get(providerId);
    if (s) s.probeClaimedAt = null;
  }

  get(providerId: string): ProviderHealthSnapshot | undefined {
    const s = this.state.get(providerId);
    return s ? this.snapshotOf(s) : undefined;
  }

  all(): ProviderHealthSnapshot[] {
    return [...this.state.values()].map((s) => this.snapshotOf(s));
  }

  private probeActive(s: State): boolean {
    return s.probeClaimedAt !== null && this.now() - s.probeClaimedAt < s.probeTtlMs;
  }

  private snapshotOf(s: State): ProviderHealthSnapshot {
    const { recent: _recent, probeClaimedAt: _c, probeTtlMs: _t, ...rest } = s;
    return { ...rest, recentFailureRate: failureRate(s), probeInFlight: this.probeActive(s) };
  }
}

function pushOutcome(s: State, failed: boolean): void {
  s.recent.push(failed);
  if (s.recent.length > RECENT_WINDOW) s.recent.shift();
}

function failureRate(s: State): number | null {
  if (s.recent.length < RECENT_MIN) return null;
  return s.recent.filter(Boolean).length / s.recent.length;
}
