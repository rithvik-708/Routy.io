export const RATES = { CA: 0.0725, NY: 0.04, OR: 0 };

export function taxFor(amount, region) {
  const rate = RATES[region] ?? 0;
  return Math.round(amount * rate);
}
