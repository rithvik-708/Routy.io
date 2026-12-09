/**
 * Parse a URL query string into an object.
 *
 * - A leading "?" is ignored. Pairs are separated by "&"; empty pairs are skipped.
 * - "key=value"; a pair without "=" has the value "" ("flag" -> { flag: "" }). Only the first "=" splits.
 * - Keys and values are decoded: "+" becomes a space, then percent-decoding. A pair whose key or value
 *   is not valid percent-encoding is skipped. A pair whose decoded key is empty is skipped.
 * - A repeated key collects its values in order: the first occurrence is a string, from the second
 *   on the value is an array ("a=1&a=2" -> { a: ["1", "2"] }).
 * - "key[]=v" always gives an array, even once ("a[]=1" -> { a: ["1"] }).
 * - "key[sub]=v" gives one level of nesting ("a[b]=1&a[c]=2" -> { a: { b: "1", c: "2" } }); a repeated
 *   "key[sub]" keeps the last value.
 * - The keys "__proto__", "constructor" and "prototype" are skipped, at either level.
 */
const BLOCKED = new Set(["__proto__", "constructor", "prototype"]);

function decode(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

export function parseQuery(qs) {
  const out = {};
  const text = qs.startsWith("?") ? qs.slice(1) : qs;
  for (const pair of text.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? "" : pair.slice(eq + 1);
    const key = decode(rawKey);
    const value = decode(rawValue);
    if (key === null || value === null || key === "") continue;
    const m = /^([^[\]]+)\[([^[\]]*)\]$/.exec(key);
    if (m) {
      const [, base, sub] = m;
      if (BLOCKED.has(base)) continue;
      if (sub === "") {
        if (!Array.isArray(out[base])) out[base] = [];
        out[base].push(value);
      } else {
        if (BLOCKED.has(sub)) continue;
        if (typeof out[base] !== "object" || out[base] === null || Array.isArray(out[base])) out[base] = {};
        out[base][sub] = value;
      }
      continue;
    }
    if (BLOCKED.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
  }
  return out;
}
