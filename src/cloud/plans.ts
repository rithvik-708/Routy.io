/** Plans as the gateway needs them (contract C8). Prices are not the gateway's business. */

export type Plan = "free" | "pro" | "enterprise";

export const PLANS: readonly Plan[] = ["free", "pro", "enterprise"];

/** Default daily request limit per project when `projects.daily_request_limit` is null (null = none). */
export const DEFAULT_DAILY_REQUEST_LIMIT: Readonly<Record<Plan, number | null>> = {
  free: 5_000,
  pro: null,
  enterprise: null,
};

/** A project's effective daily limit: its own override, else the plan default. */
export const effectiveDailyRequestLimit = (plan: Plan, override: number | null): number | null => override ?? DEFAULT_DAILY_REQUEST_LIMIT[plan];
