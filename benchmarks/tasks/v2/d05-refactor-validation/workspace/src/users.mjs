function requireFields(obj, fields) {
  for (const f of fields) if (obj[f] === undefined || obj[f] === "") throw new Error("missing field: " + f);
}

function isEmail(s) {
  return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s);
}

export function createUser(input) {
  requireFields(input, ["name", "email"]);
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { name: input.name, email: input.email, role: input.role ?? "member" };
}
