/** Parse "MAJOR.MINOR.PATCH" (no prerelease/build metadata). */
export function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  if (!m) throw new TypeError("invalid version: " + v);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** -1, 0 or 1. */
export function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
