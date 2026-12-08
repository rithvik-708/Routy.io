export function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new TypeError("invalid date: " + s);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

export function formatDate(d) {
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0");
}

export function addDays(d, n) {
  return new Date(d.getTime() + n * 86400000);
}

export function isWeekend(d) {
  const w = d.getUTCDay();
  return w === 0 || w === 6;
}
