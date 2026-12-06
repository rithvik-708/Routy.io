import { compare, parse } from "./semver.mjs";

const fmt = (a) => a.join(".");

function partial(s) {
  const m = /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(s);
  if (!m) throw new TypeError("invalid range: " + s);
  const parts = [m[1], m[2], m[3]].map((p) => (p === undefined || /[xX*]/.test(p) ? null : Number(p)));
  for (let i = 1; i < 3; i++) if (parts[i] !== null && parts[i - 1] === null) throw new TypeError("invalid range: " + s);
  return parts;
}

function wildcard([a, b, c]) {
  if (a === null) return [];
  if (b === null) return [[">=", [a, 0, 0]], ["<", [a + 1, 0, 0]]];
  if (c === null) return [[">=", [a, b, 0]], ["<", [a, b + 1, 0]]];
  return [["=", [a, b, c]]];
}

function comparators(token) {
  let m;
  if ((m = /^(>=|<=|>|<|=)?(.*)$/.exec(token)) && m[1] && m[1] !== "=") {
    parse(m[2]);
    return [[m[1], parse(m[2])]];
  }
  if (token.startsWith("~")) {
    const [a, b, c] = partial(token.slice(1));
    if (a === null) return [];
    if (b === null) return [[">=", [a, 0, 0]], ["<", [a + 1, 0, 0]]];
    return [[">=", [a, b, c ?? 0]], ["<", [a, b + 1, 0]]];
  }
  if (token.startsWith("^")) {
    const [a, b, c] = partial(token.slice(1));
    if (a === null) return [];
    if (b === null) return [[">=", [a, 0, 0]], ["<", [a + 1, 0, 0]]];
    const lo = [a, b, c ?? 0];
    if (a > 0) return [[">=", lo], ["<", [a + 1, 0, 0]]];
    if (b > 0 || c === null) return [[">=", lo], ["<", [0, b + 1, 0]]];
    return [[">=", lo], ["<", [0, 0, c + 1]]];
  }
  return wildcard(partial(token.startsWith("=") ? token.slice(1) : token));
}

function test(v, [op, target]) {
  const c = compare(v, fmt(target));
  return op === ">=" ? c >= 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : op === "<" ? c < 0 : c === 0;
}

export function satisfies(version, range) {
  parse(version);
  const alternatives = range.split("||").map((s) => s.trim());
  const sets = alternatives.map((alt) => {
    if (alt === "") throw new TypeError("invalid range: " + range);
    return alt.split(/\s+/).flatMap(comparators);
  });
  return sets.some((cs) => cs.every((c) => test(version, c)));
}
