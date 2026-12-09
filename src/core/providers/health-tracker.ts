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

/**
 * Passive provider health derived from live traffic. No background polling.
 * healthy: last call succeeded (or no failures yet); degraded: 1-2 consecutive
 * failures; down: >= downThreshold consecutive failures. One success resets it.
 */
export class ProviderHealthTracker {
  private readonly state = new Map<string, ProviderHealthSnapshot>();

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
      });
    }
  }

  recordSuccess(providerId: string): void {
    this.register(providerId);
    const s = this.state.get(providerId)!;
    s.consecutiveFailures = 0;
    s.totalSuccesses += 1;
    s.lastSuccessAt = new Date().toISOString();
    s.status = "healthy";
  }

  recordFailure(providerId: string, kind: ProviderErrorKind): void {
    if (!HEALTH_RELEVANT.has(kind)) return;
    this.register(providerId);
    const s = this.state.get(providerId)!;
    s.consecutiveFailures += 1;
    s.totalFailures += 1;
    s.lastFailureAt = new Date().toISOString();
    s.lastErrorKind = kind;
    s.status = s.consecutiveFailures >= this.downThreshold ? "down" : "degraded";
  }

  get(providerId: string): ProviderHealthSnapshot | undefined {
    const s = this.state.get(providerId);
    return s ? { ...s } : undefined;
  }

  all(): ProviderHealthSnapshot[] {
    return [...this.state.values()].map((s) => ({ ...s }));
  }
}
