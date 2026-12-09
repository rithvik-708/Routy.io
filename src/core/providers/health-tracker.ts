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

type State = Omit<ProviderHealthSnapshot, "recentFailureRate"> & { recent: boolean[] };

/**
 * Passive provider health derived from live traffic. No background polling.
 *   down:     >= downThreshold consecutive failures, or at least half of the last
 *             RECENT_WINDOW calls failed (a model failing every other request is down too);
 *   degraded: 1-2 consecutive failures, or a success while the recent failure rate is
 *             still at the limit;
 *   healthy:  otherwise.
 */
export class ProviderHealthTracker {
  private readonly state = new Map<string, State>();

  constructor(private readonly downThreshold = 3) {}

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
        recent: [],
      });
    }
  }

  recordSuccess(providerId: string): void {
    this.register(providerId);
    const s = this.state.get(providerId)!;
    s.consecutiveFailures = 0;
    s.totalSuccesses += 1;
    s.lastSuccessAt = new Date().toISOString();
    pushOutcome(s, false);
    const rate = failureRate(s);
    s.status = rate !== null && rate >= RECENT_FAILURE_LIMIT ? "degraded" : "healthy";
  }

  recordFailure(providerId: string, kind: ProviderErrorKind): void {
    if (!HEALTH_RELEVANT.has(kind)) return;
    this.register(providerId);
    const s = this.state.get(providerId)!;
    s.consecutiveFailures += 1;
    s.totalFailures += 1;
    s.lastFailureAt = new Date().toISOString();
    s.lastErrorKind = kind;
    pushOutcome(s, true);
    const rate = failureRate(s);
    s.status = s.consecutiveFailures >= this.downThreshold || (rate !== null && rate >= RECENT_FAILURE_LIMIT) ? "down" : "degraded";
  }

  get(providerId: string): ProviderHealthSnapshot | undefined {
    const s = this.state.get(providerId);
    return s ? snapshotOf(s) : undefined;
  }

  all(): ProviderHealthSnapshot[] {
    return [...this.state.values()].map(snapshotOf);
  }
}

function snapshotOf(s: State): ProviderHealthSnapshot {
  const { recent: _recent, ...rest } = s;
  return { ...rest, recentFailureRate: failureRate(s) };
}

function pushOutcome(s: State, failed: boolean): void {
  s.recent.push(failed);
  if (s.recent.length > RECENT_WINDOW) s.recent.shift();
}

function failureRate(s: State): number | null {
  if (s.recent.length < RECENT_MIN) return null;
  return s.recent.filter(Boolean).length / s.recent.length;
}
