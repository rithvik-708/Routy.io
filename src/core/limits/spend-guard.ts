import { RoutyError } from "../../utils/errors.js";

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/** 429 with the seconds until the cap resets, sent as Retry-After so SDKs stop retrying at once. */
export class DailySpendCapError extends RoutyError {
  constructor(
    capUsd: number,
    resetAt: string,
    readonly retryAfterSeconds: number,
  ) {
    super({
      status: 429,
      type: "rate_limit_error",
      code: "daily_spend_cap_reached",
      message: `Routy's daily spend cap (ROUTY_DAILY_SPEND_CAP_USD = ${capUsd} USD, estimated at list prices) has been reached. Requests resume at ${resetAt}. Raise the cap if this is expected traffic.`,
    });
  }
}

/**
 * A daily ceiling on estimated spend (UTC day), counted in this process from each request's
 * estimated cost, discarded retry attempts included. Seeded at startup from today's telemetry
 * when a database is configured, so a restart does not reset the count.
 *
 * Limits, by design: a request is counted when it finishes, so requests already in flight when
 * the cap is reached still complete (overshoot up to their cost); a stream that ends before the
 * provider reports usage has no known cost and is not counted; with several instances each
 * enforces the cap on its own traffic (plus the seeded total).
 */
export class SpendGuard {
  private day: string;
  private spentUsd = 0;

  constructor(
    readonly capUsd: number,
    private readonly now: () => number = Date.now,
  ) {
    this.day = utcDay(now());
  }

  private roll(): void {
    const today = utcDay(this.now());
    if (today !== this.day) {
      this.day = today;
      this.spentUsd = 0;
    }
  }

  /** Add the spend already recorded today (startup seed). */
  seed(usd: number): void {
    this.roll();
    if (Number.isFinite(usd) && usd > 0) this.spentUsd += usd;
  }

  /** Count a finished request's estimated cost (null = unknown, not counted). */
  add(usd: number | null): void {
    this.roll();
    if (usd !== null && Number.isFinite(usd) && usd > 0) this.spentUsd += usd;
  }

  get spent(): number {
    this.roll();
    return this.spentUsd;
  }

  /** Throws a 429 once today's estimated spend has reached the cap. */
  assertUnderCap(): void {
    this.roll();
    if (this.spentUsd >= this.capUsd) {
      const next = new Date(`${this.day}T00:00:00Z`).getTime() + 86_400_000;
      throw new DailySpendCapError(this.capUsd, new Date(next).toISOString(), Math.max(1, Math.ceil((next - this.now()) / 1000)));
    }
  }
}
