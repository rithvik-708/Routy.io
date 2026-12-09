export function pad(n, width = 2) {
  return String(n).padStart(width, "0");
}

export function money(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

// Not exported: internal helper.
function trim(s) {
  return s.trim();
}
export const VERSION = "1.0.0";
