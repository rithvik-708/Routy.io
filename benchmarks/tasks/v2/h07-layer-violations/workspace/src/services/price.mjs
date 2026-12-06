import { listPrice } from "../data/prices.mjs";
import { badge } from "../ui/view.mjs";

export const priceOf = (sku) => listPrice(sku);
export const priceBadge = (sku) => badge(listPrice(sku));
