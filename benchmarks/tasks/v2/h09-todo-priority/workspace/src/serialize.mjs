export function toLine(t) {
  return (t.done ? "[x] " : "[ ] ") + t.title;
}

export function fromLine(line) {
  const m = /^\[( |x)\] (.+)$/.exec(line);
  if (!m) throw new SyntaxError("bad line: " + line);
  return { done: m[1] === "x", title: m[2] };
}
