/**
 * Parse a page-range expression into a sorted array of unique page numbers.
 *
 *   parseRange("1-3,5")      -> [1, 2, 3, 5]
 *   parseRange(" 7 , 2-3 ")  -> [2, 3, 7]      whitespace is ignored
 *   parseRange("4,4,3-4")    -> [3, 4]         duplicates are removed
 *   parseRange("")           -> []
 *
 * Ranges are inclusive. A reversed range such as "5-3" throws RangeError.
 * Any token that is not a positive integer or a range of two positive integers
 * (e.g. "a", "1-", "0", "2-x") throws SyntaxError.
 */
export function parseRange(expr) {
  const out = new Set();
  const text = expr.replace(/\s+/g, "");
  if (text === "") return [];
  for (const token of text.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!m) throw new SyntaxError("bad token: " + token);
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b < 1) throw new SyntaxError("pages start at 1: " + token);
    if (b < a) throw new RangeError("reversed range: " + token);
    for (let p = a; p < b || p === a; p++) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}
