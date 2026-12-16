import { RoutyError } from "../../utils/errors.js";

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export const dailySpendCapReached = (capUsd: number, resetAt: string) =>
  new RoutyError({
    status: 429,
    type: "rate_limit_error",
    code: "daily_spend_cap_reached",
    message: `Routy's daily spend cap (ROUTY_DAILY_SPEND_CAP_USD = ${capUsd} USD, estimated at list prices) has been reached. Requests resume at ${resetAt}. Raise the cap or set ROUTY_PASSTHROUGH=1 only if this is expected traffic.`,
  });

/**
 * A daily ceiling on estimated spend (UTC day), counted in this process from each request's
 * estimated cost. Seeded at startup from today's telemetry when a database is configured, so a
 * restart does not reset the count. With several instances each enforces the cap on its own
 * traffic (plus the seeded total).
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
      throw dailySpendCapReached(this.capUsd, new Date(next).toISOString());
    }
  }
}
