// Halves round up, in integer arithmetic.
export function lineAmount(line) {
  const pct = line.discountPct ?? 0;
  return Math.floor((line.quantity * line.unitCents * (100 - pct) + 50) / 100);
}
