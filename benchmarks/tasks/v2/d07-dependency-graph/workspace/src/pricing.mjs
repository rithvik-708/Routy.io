import { MAX_ITEMS } from "./orders/service.mjs";
import { format } from "./util/money.mjs";

export function priceOf(o) {
  if (o.items.length > MAX_ITEMS) throw new Error("too many items");
  return o.items.reduce((s, i) => s + i.price, 0);
}

export const show = (o) => format(priceOf(o));
