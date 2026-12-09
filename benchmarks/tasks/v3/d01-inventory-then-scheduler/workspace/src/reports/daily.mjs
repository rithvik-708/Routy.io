import { isoDate } from "../util/dates.mjs";

export function dailyReport(day, entries) {
  return `${isoDate(day)}: ${entries.length} entries`;
}
