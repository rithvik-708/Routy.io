import { loadCart } from "../data/carts.mjs";
import { priceOf } from "./price.mjs";
import { money } from "../util/format.mjs";

export const cartTotal = (id) => loadCart(id).reduce((s, sku) => s + priceOf(sku), 0);
export const show = (id) => money(cartTotal(id));
