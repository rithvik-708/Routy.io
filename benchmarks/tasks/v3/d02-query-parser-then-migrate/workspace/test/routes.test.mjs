import { test } from "node:test";
import assert from "node:assert/strict";
import { after } from "node:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// A reference parseQuery, so these tests check the routes only, not src/query.mjs.
const PARSER = "/**\n * Parse a URL query string into an object.\n *\n * - A leading \"?\" is ignored. Pairs are separated by \"&\"; empty pairs are skipped.\n * - \"key=value\"; a pair without \"=\" has the value \"\" (\"flag\" -> { flag: \"\" }). Only the first \"=\" splits.\n * - Keys and values are decoded: \"+\" becomes a space, then percent-decoding. A pair whose key or value\n *   is not valid percent-encoding is skipped. A pair whose decoded key is empty is skipped.\n * - A repeated key collects its values in order: the first occurrence is a string, from the second\n *   on the value is an array (\"a=1&a=2\" -> { a: [\"1\", \"2\"] }).\n * - \"key[]=v\" always gives an array, even once (\"a[]=1\" -> { a: [\"1\"] }).\n * - \"key[sub]=v\" gives one level of nesting (\"a[b]=1&a[c]=2\" -> { a: { b: \"1\", c: \"2\" } }); a repeated\n *   \"key[sub]\" keeps the last value.\n * - The keys \"__proto__\", \"constructor\" and \"prototype\" are skipped, at either level.\n */\nconst BLOCKED = new Set([\"__proto__\", \"constructor\", \"prototype\"]);\n\nfunction decode(s) {\n  try {\n    return decodeURIComponent(s.replace(/\\+/g, \" \"));\n  } catch {\n    return null;\n  }\n}\n\nexport function parseQuery(qs) {\n  const out = {};\n  const text = qs.startsWith(\"?\") ? qs.slice(1) : qs;\n  for (const pair of text.split(\"&\")) {\n    if (pair === \"\") continue;\n    const eq = pair.indexOf(\"=\");\n    const rawKey = eq === -1 ? pair : pair.slice(0, eq);\n    const rawValue = eq === -1 ? \"\" : pair.slice(eq + 1);\n    const key = decode(rawKey);\n    const value = decode(rawValue);\n    if (key === null || value === null || key === \"\") continue;\n    const m = /^([^[\\]]+)\\[([^[\\]]*)\\]$/.exec(key);\n    if (m) {\n      const [, base, sub] = m;\n      if (BLOCKED.has(base)) continue;\n      if (sub === \"\") {\n        if (!Array.isArray(out[base])) out[base] = [];\n        out[base].push(value);\n      } else {\n        if (BLOCKED.has(sub)) continue;\n        if (typeof out[base] !== \"object\" || out[base] === null || Array.isArray(out[base])) out[base] = {};\n        out[base][sub] = value;\n      }\n      continue;\n    }\n    if (BLOCKED.has(key)) continue;\n    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;\n    else if (Array.isArray(out[key])) out[key].push(value);\n    else out[key] = [out[key], value];\n  }\n  return out;\n}\n";
// Inside the workspace: the test sandbox may only write there.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, ".routes-check-"));
after(() => rmSync(dir, { recursive: true, force: true }));
cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
writeFileSync(join(dir, "src/query.mjs"), PARSER);
const load = async (name) => (await import(pathToFileURL(join(dir, "src/routes", `${name}.mjs`)).href))[`${name}Handler`];

for (const name of ["users","orders","search","products","reports","admin"]) {
  test(`${name} reads page and q`, async () => {
    const handler = await load(name);
    assert.deepEqual(handler({ query: "?page=3&q=shoes" }), { route: name, page: 3, q: "shoes" });
    assert.deepEqual(handler({ query: "" }), { route: name, page: 1, q: null });
  });
}
