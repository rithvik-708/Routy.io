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
export function parseQuery(qs) {
  throw new Error("not implemented");
}
