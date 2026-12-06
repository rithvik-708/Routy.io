import { requireFields, isEmail } from "./validate.mjs";

export function createOrder(input) {
  requireFields(input, ["sku", "qty", "email"]);
  if (!Number.isInteger(input.qty) || input.qty < 1) throw new Error("qty must be a positive integer");
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { sku: input.sku, qty: input.qty, email: input.email, status: "new" };
}
