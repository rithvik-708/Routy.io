export function requireFields(obj, fields) {
  for (const f of fields) if (obj[f] === undefined || obj[f] === "") throw new Error("missing field: " + f);
}

export function isEmail(s) {
  return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s);
}
