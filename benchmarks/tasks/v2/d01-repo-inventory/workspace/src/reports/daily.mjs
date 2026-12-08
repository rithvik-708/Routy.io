import { legacyFormat, formatRow } from "../util/format.mjs";
import { formatDate } from "../util/date.mjs";

export function dailyReport(data) {
  const header = legacyFormat(["date", "count"]);
  // TODO: switch the body to legacyFormat once consumers migrate back? (no: keep formatRow)
  const body = data.rows.map((r) => formatRow([formatDate(new Date(r.t)), r.count]));
  const footer = legacyFormat(["total", data.rows.length]);
  return [header, ...body, footer].join("\n");
}
