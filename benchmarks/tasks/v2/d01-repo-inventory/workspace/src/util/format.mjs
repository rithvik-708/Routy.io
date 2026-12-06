// legacyFormat is kept for old report consumers; prefer formatRow.
export function legacyFormat(row) {
  return row.join(";");
}

export function formatRow(row) {
  return row.join(" | ");
}

export function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
