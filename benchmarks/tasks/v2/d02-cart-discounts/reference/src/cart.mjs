import { applyDiscounts } from "./discounts.mjs";
import { taxFor } from "./tax.mjs";

export function subtotalOf(items) {
  return items.reduce((sum, it) => sum + it.qty * it.price, 0);
}

export function checkout(items, { codes = [], region }) {
  const subtotal = subtotalOf(items);
  const discounted = applyDiscounts(subtotal, codes);
  const tax = taxFor(discounted, region);
  return { subtotal, discount: subtotal - discounted, tax, total: discounted + tax };
}
