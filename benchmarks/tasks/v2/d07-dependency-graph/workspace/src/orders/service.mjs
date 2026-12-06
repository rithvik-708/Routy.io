import { saveOrder } from "./repo.mjs";
import { validateOrder } from "./validate.mjs";

export function placeOrder(o) {
  validateOrder(o);
  return saveOrder(o);
}

export const MAX_ITEMS = 50;
