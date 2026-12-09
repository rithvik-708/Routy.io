export function taxFor(lines, amounts, rateBp) {
  const base = amounts.reduce((a, x) => a + x, 0);
  return Math.floor((base * rateBp) / 10000);
}
