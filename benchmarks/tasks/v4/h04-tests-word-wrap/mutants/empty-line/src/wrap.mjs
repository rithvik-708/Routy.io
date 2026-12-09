/**
 * wrap(text, width): break text into lines of at most `width` characters.
 * - width must be an integer >= 1, otherwise throw RangeError("width must be a positive integer").
 * - Words are separated by runs of whitespace (spaces, tabs, newlines); leading and trailing whitespace is ignored.
 * - Lines are filled greedily: a word joins the current line (after one space) if the result is at most width
 *   characters long; otherwise it starts a new line.
 * - A word longer than width is split into chunks of width characters (the last one may be shorter), and each
 *   chunk is placed like a word.
 * - Empty or whitespace-only text gives [].
 */
export function wrap(text, width) {
  if (!Number.isInteger(width) || width < 1) throw new RangeError("width must be a positive integer");
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const pieces = [];
  for (const w of words) {
    for (let i = 0; i < w.length; i += width) pieces.push(w.slice(i, i + width));
  }
  const lines = [];
  let line = "";
  for (const p of pieces) {
    if (line === "") line = p;
    else if (line.length + 1 + p.length <= width) line += " " + p;
    else {
      lines.push(line);
      line = p;
    }
  }
  lines.push(line);
  return lines;
}
