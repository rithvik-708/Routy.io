/**
 * Remove local filesystem paths (they carry the OS user name) from published benchmark result files.
 *
 *   pnpm tsx scripts/redact-results.ts <file.json|file.jsonl|file.md> [...]  [--check]
 *
 * Works on the raw text, so every byte that is not part of a local path is kept as is (formatting,
 * number spelling, key order). For JSON / JSONL it then verifies that the parsed data is identical
 * except for string values that changed only by redaction. --check reports without writing.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { redactLocalPaths } from "../benchmarks/lib/redact.js";

function sameExceptRedaction(before: unknown, after: unknown, path = "$"): string | null {
  if (typeof before === "string" && typeof after === "string") return before === after || redactLocalPaths(before) === after ? null : `${path}: string changed beyond redaction`;
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) return `${path}: array length changed`;
    for (let i = 0; i < before.length; i++) {
      const d = sameExceptRedaction(before[i], after[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (before && after && typeof before === "object" && typeof after === "object") {
    const kb = Object.keys(before);
    const ka = Object.keys(after);
    if (kb.join("\u0000") !== ka.join("\u0000")) return `${path}: keys changed`;
    for (const k of kb) {
      const d = sameExceptRedaction((before as Record<string, unknown>)[k], (after as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return Object.is(before, after) ? null : `${path}: value changed`;
}

const args = process.argv.slice(2);
const check = args.includes("--check");
const files = args.filter((a) => a !== "--check");
if (!files.length) throw new Error("usage: redact-results.ts <files...> [--check]");

let failed = false;
for (const file of files) {
  const raw = readFileSync(file, "utf8");
  const out = redactLocalPaths(raw);
  const changedLines = raw.split("\n").filter((l, i) => l !== out.split("\n")[i]).length;
  if (file.endsWith(".json") || file.endsWith(".jsonl")) {
    const parse = (t: string) => (file.endsWith(".jsonl") ? t.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : JSON.parse(t));
    const diff = sameExceptRedaction(parse(raw), parse(out));
    if (diff) {
      console.error(`${file}: NOT written, ${diff}`);
      failed = true;
      continue;
    }
  }
  if (!check && out !== raw) writeFileSync(file, out);
  console.log(`${file}: ${changedLines} line(s) ${check ? "would change" : out === raw ? "unchanged" : "redacted"}`);
}
if (failed) process.exitCode = 1;
