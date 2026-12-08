function requireFields(obj, fields) {
  for (const f of fields) if (obj[f] === undefined || obj[f] === "") throw new Error("missing field: " + f);
}

function isEmail(s) {
  return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s);
}

export function createOrder(input) {
  requireFields(input, ["sku", "qty", "email"]);
  if (!Number.isInteger(input.qty) || input.qty < 1) throw new Error("qty must be a positive integer");
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { sku: input.sku, qty: input.qty, email: input.email, status: "new" };
}
