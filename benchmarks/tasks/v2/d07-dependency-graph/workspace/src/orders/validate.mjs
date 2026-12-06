import { priceOf } from "../pricing.mjs";

export function validateOrder(o) {
  if (priceOf(o) <= 0) throw new Error("empty order");
}
