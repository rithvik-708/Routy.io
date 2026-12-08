import { count } from "./count.mjs";

/** argv: options followed by the text, e.g. ["--lines", "a\nb"]. Returns the output string. */
export function run(argv) {
  const opts = argv.filter((a) => a.startsWith("--"));
  const text = argv.filter((a) => !a.startsWith("--")).join(" ");
  for (const o of opts) if (!["--lines", "--words"].includes(o)) throw new Error("unknown option: " + o);
  const c = count(text);
  if (opts.includes("--lines")) return String(c.lines);
  if (opts.includes("--words")) return String(c.words);
  return c.lines + " " + c.words + " " + c.chars;
}
