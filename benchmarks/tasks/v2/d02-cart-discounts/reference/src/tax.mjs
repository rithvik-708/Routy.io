export const RATES = { CA: 0.0725, NY: 0.04, OR: 0 };

export function taxFor(amount, region) {
  if (!(region in RATES)) throw new Error("unknown region: " + region);
  return Math.round(amount * RATES[region]);
}
