// Deprecated: splits on & and =, no decoding, last value wins.
export function legacyParse(qs) {
  const out = {};
  for (const pair of qs.replace(/^\?/, "").split("&")) {
    if (!pair) continue;
    const [k, v = ""] = pair.split("=");
    out[k] = v;
  }
  return out;
}
