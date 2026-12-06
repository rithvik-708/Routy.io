import { count } from "./count.mjs";

export function run(argv) {
  const opts = argv.filter((a) => a.startsWith("--"));
  const text = argv.filter((a) => !a.startsWith("--")).join(" ");
  for (const o of opts) if (!["--lines", "--words", "--json"].includes(o)) throw new Error("unknown option: " + o);
  const c = count(text);
  const json = opts.includes("--json");
  if (opts.includes("--lines")) return json ? JSON.stringify({ lines: c.lines }) : String(c.lines);
  if (opts.includes("--words")) return json ? JSON.stringify({ words: c.words }) : String(c.words);
  return json ? JSON.stringify(c) : c.lines + " " + c.words + " " + c.chars;
}
