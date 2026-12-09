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
  /**
   * Times in a row the target was marked down without a success in between: 1 on the
   * first trip, +1 for each failed half-open probe. Lengthens the cooldown.
   */
  trips: number;
  /** A half-open probe request is in flight (no other request may probe meanwhile). */
  probeInFlight: boolean;
}

/** Failures that say something about the provider (not about the client's request). */
const HEALTH_RELEVANT: ReadonlySet<ProviderErrorKind> = new Set([
  "auth",
  "rate_limit",
  "timeout",
  "unavailable",
  "bad_response",
  "network",
]);

type State = Omit<ProviderHealthSnapshot, "probeInFlight"> & {
  /** When the current half-open probe was claimed (ms), or null. */
  probeClaimedAt: number | null;
  probeTtlMs: number;
};

/**
 * Passive provider health derived from live traffic. No background polling.
 * healthy: last call succeeded (or no failures yet); degraded: 1-2 consecutive
 * failures; down: >= downThreshold consecutive failures. One success resets it.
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
  ) {}

  register(providerId: string): void {
    if (!this.state.has(providerId)) {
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
    s.status = "healthy";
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
    s.status = s.consecutiveFailures >= this.downThreshold ? "down" : "degraded";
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
    const { probeClaimedAt: _c, probeTtlMs: _t, ...rest } = s;
    return { ...rest, probeInFlight: this.probeActive(s) };
  }
}
