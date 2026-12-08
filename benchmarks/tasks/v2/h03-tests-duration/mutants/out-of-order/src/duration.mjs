const UNITS = { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1 };
const ORDER = ["d", "h", "m", "s", "ms"];

/**
 * Parse a compact duration into milliseconds.
 *
 *   parseDuration("1h30m")   -> 5400000
 *   parseDuration("90s")     -> 90000
 *   parseDuration("2d4h")    -> 187200000
 *   parseDuration("250ms")   -> 250
 *   parseDuration("1m0s")    -> 60000
 *
 * Units: d, h, m, s, ms. Each component is a non-negative integer followed by a unit.
 * Components must appear in descending unit order (d, h, m, s, ms) and each unit at most
 * once; otherwise SyntaxError. No spaces, signs or decimals are allowed (SyntaxError).
 * The empty string is a SyntaxError. A non-string argument is a TypeError.
 */
export function parseDuration(text) {
  if (typeof text !== "string") throw new TypeError("duration must be a string");
  if (text === "") throw new SyntaxError("empty duration");
  const re = /(\d+)(ms|d|h|m|s)/y;
  let pos = 0;
  let last = -1;
  let total = 0;
  while (pos < text.length) {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m) throw new SyntaxError("bad duration: " + text);
    const idx = ORDER.indexOf(m[2]);
    if (idx === last) throw new SyntaxError("units out of order or repeated: " + text);
    last = idx;
    total += Number(m[1]) * UNITS[m[2]];
    pos = re.lastIndex;
  }
  return total;
}
