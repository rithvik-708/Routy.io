import { db } from "./db.mjs";
import { money } from "../util/format.mjs";
import { taxRate } from "../services/tax.mjs";

export const listPrice = (sku) => Math.round((db.prices[sku] ?? 0) * (1 + taxRate()));
export const label = (sku) => money(listPrice(sku));
