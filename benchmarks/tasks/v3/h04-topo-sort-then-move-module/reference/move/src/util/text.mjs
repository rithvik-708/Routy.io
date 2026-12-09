export function slugify(s) {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function titleCase(s) {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}
