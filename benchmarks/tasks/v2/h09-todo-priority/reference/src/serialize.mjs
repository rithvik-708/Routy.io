export function toLine(t) {
  const pr = t.priority && t.priority !== "normal" ? "(" + t.priority + ") " : "";
  return (t.done ? "[x] " : "[ ] ") + pr + t.title;
}

export function fromLine(line) {
  const m = /^\[( |x)\] (?:\((high|low)\) )?(.+)$/.exec(line);
  if (!m) throw new SyntaxError("bad line: " + line);
  return { done: m[1] === "x", title: m[3], priority: m[2] ?? "normal" };
}
