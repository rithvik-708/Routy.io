export const CODES = {
  SAVE10: { kind: "percent", value: 10 },
  SAVE25: { kind: "percent", value: 25 },
  FIVEOFF: { kind: "fixed", cents: 500 },
  TWOOFF: { kind: "fixed", cents: 200 },
};

export function applyDiscounts(subtotal, codes) {
  const unique = [...new Set(codes)];
  for (const code of unique) if (!CODES[code]) throw new Error("unknown code: " + code);
  const ds = unique.map((c) => CODES[c]);
  const pct = Math.max(0, ...ds.filter((d) => d.kind === "percent").map((d) => d.value));
  let total = subtotal - Math.round((subtotal * pct) / 100);
  for (const d of ds) if (d.kind === "fixed") total -= d.cents;
  return Math.max(0, total);
}
