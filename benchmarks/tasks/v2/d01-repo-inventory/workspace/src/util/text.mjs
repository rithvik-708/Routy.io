export function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function pad(s, n) {
  return String(s).padStart(n, " ");
}
