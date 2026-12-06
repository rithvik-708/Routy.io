export function mean(xs) {
  if (xs.length === 0) throw new RangeError("empty input");
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

// Middle value of the numbers; average of the two middle values for an even count.
export function median(xs) {
  throw new Error("not implemented");
}

// Most frequent value; ties are broken by the smallest value.
export function mode(xs) {
  throw new Error("not implemented");
}
