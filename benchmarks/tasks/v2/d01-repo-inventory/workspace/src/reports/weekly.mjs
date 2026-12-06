import { legacyFormat } from "../util/format.mjs";
import { pad } from "../util/text.mjs";

export function weeklyReport(data) {
  return data.weeks.map((w) => legacyFormat([w.label, pad(w.count, 6)])).join("\n");
}
