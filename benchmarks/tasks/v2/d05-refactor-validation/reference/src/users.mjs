import { requireFields, isEmail } from "./validate.mjs";

export function createUser(input) {
  requireFields(input, ["name", "email"]);
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { name: input.name, email: input.email, role: input.role ?? "member" };
}
