import { pad } from "./format.mjs";

export function isoDate(d) {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function addDays(d, n) {
  return new Date(d.getTime() + n * 86_400_000);
}

export function isWeekend(d) {
  return d.getUTCDay() === 0 || d.getUTCDay() === 6;
}
