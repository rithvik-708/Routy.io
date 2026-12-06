export const CODES = {
  SAVE10: { kind: "percent", value: 10 },
  SAVE25: { kind: "percent", value: 25 },
  FIVEOFF: { kind: "fixed", cents: 500 },
  TWOOFF: { kind: "fixed", cents: 200 },
};

export function applyDiscounts(subtotal, codes) {
  let total = subtotal;
  for (const code of codes) {
    const d = CODES[code];
    if (!d) continue;
    if (d.kind === "percent") total -= Math.round((total * d.value) / 100);
    else total -= d.cents;
  }
  return Math.max(0, total);
}
