import { formatMoney } from "./money.mjs";

export function reportRow(row) {
  return [row.label, formatMoney(row.cents), formatMoney(-row.refundCents)].join(" | ");
}
