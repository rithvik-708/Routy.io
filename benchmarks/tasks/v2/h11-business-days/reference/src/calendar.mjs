import { addDays, formatDate, isWeekend, parseDate } from "./dates.mjs";

export function isBusinessDay(date, holidays = []) {
  return !isWeekend(parseDate(date)) && !holidays.includes(date);
}

export function addBusinessDays(date, n, holidays = []) {
  if (!Number.isInteger(n)) throw new RangeError("n must be an integer");
  let d = parseDate(date);
  const ok = (x) => !isWeekend(x) && !holidays.includes(formatDate(x));
  if (n === 0) {
    while (!ok(d)) d = addDays(d, 1);
    return formatDate(d);
  }
  const step = n > 0 ? 1 : -1;
  let left = Math.abs(n);
  while (left > 0) {
    d = addDays(d, step);
    if (ok(d)) left--;
  }
  return formatDate(d);
}
