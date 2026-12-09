export function lineAmount(line) {
  const gross = line.quantity * line.unitCents;
  return gross - Math.round((gross * (line.discountPct ?? 0)) / 100);
}
