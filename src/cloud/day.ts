/** Days are UTC calendar days (contract C3): 00:00 UTC = 05:30 IST. */
export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);

const DAY_MS = 86_400_000;

/** The start of the UTC day after `now`, in epoch ms. */
export const nextUtcMidnight = (now: number): number => (Math.floor(now / DAY_MS) + 1) * DAY_MS;

/** Retry-After for anything that resets at 00:00 UTC; at least 1. */
export const secondsToUtcMidnight = (now: number): number => Math.max(1, Math.ceil((nextUtcMidnight(now) - now) / 1000));
