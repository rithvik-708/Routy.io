import { formatMoney } from "./money.mjs";

export function cartLine(item) {
  return `${item.name}: ${formatMoney(item.cents * item.quantity)}`;
}
