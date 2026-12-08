import { lineAmount } from "./lines.mjs";
import { taxFor } from "./tax.mjs";

export function invoice(lines, rateBp) {
  const amounts = lines.map(lineAmount);
  const subtotal = amounts.reduce((a, x) => a + x, 0);
  const tax = taxFor(lines, amounts, rateBp);
  return { subtotal, tax, total: subtotal + tax };
}
