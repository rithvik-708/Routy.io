export function count(text) {
  const lines = text === "" ? 0 : text.split("\n").length;
  const words = text.split(/\s+/).filter(Boolean).length;
  return { lines, words, chars: text.length };
}
