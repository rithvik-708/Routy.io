import { formatMoney } from "./money.mjs";

export function receiptTotal(items) {
  return `Total: ${formatMoney(items.reduce((a, i) => a + i.cents, 0))}`;
}
