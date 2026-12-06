export function slugify(input, options = {}) {
  let s = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const max = options.maxLength;
  if (max !== undefined && s.length > max) {
    const cut = s.slice(0, max);
    const midWord = s[max] !== "-";
    const lastHyphen = cut.lastIndexOf("-");
    s = midWord && lastHyphen > 0 ? cut.slice(0, lastHyphen) : cut;
    s = s.replace(/-+$/g, "");
  }
  return s;
}
