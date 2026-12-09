export function taxFor(lines, amounts, rateBp) {
  const base = amounts.reduce((a, x, i) => (lines[i].taxable ? a + x : a), 0);
  return Math.floor((base * rateBp + 5000) / 10000);
}
