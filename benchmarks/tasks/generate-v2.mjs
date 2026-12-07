// Generator for benchmarks/tasks/v2: multi-turn agent tasks on small repository fixtures.
// Usage: node benchmarks/tasks/generate-v2.mjs benchmarks/tasks/v2
// Regenerates the committed dataset byte-for-byte. Never edit v2 in place after holdout results exist: create v3.
//
// Layout per task:
//   task.json              schema: benchmarks/lib/tasks.ts
//   workspace/             what the agent starts with (copied to a temp dir)
//   hidden/                tests copied in only at evaluation time (agent never sees them)
//   reference/             overlay that makes the task pass (used by the dataset self-tests)
//   mutants/<name>/        overlays for test-generation tasks (agent tests must fail on each)
//   reference-tests/       a test file that kills every mutant (self-test only)
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = process.argv[2];
if (!ROOT) throw new Error("usage: generate-v2.mjs <benchmarks/tasks/v2>");
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });

const ids = [];
function put(id, rel, content) {
  const p = join(ROOT, id, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof content === "string" ? content.replace(/^\n/, "") : JSON.stringify(content, null, 2) + "\n");
}
function task(def, files = {}) {
  ids.push(def.id);
  put(def.id, "task.json", { kind: "agent", maxTokens: 16384, ...def });
  for (const [k, v] of Object.entries(files)) put(def.id, k, v);
}
const PKG = { type: "module", private: true, scripts: { test: "node --test" } };
const T = (body) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body.replace(/^\n/, "")}`;

// =====================================================================================
// DEV
// =====================================================================================

// ---- d01: repository exploration -> JSON answer file -------------------------------
task(
  {
    id: "d01-repo-inventory",
    split: "dev",
    category: "tool_orchestration",
    taskType: "repository_exploration",
    complexity: "moderate",
    description: "Answer four questions about a repository by exploring it; write answers.json.",
    expectedTools: ["list_files", "read_file", "search_files", "write_file"],
    prompt: `Explore this repository and answer the following questions. Write your answers to a new file \`answers.json\` at the repository root, as a JSON object with exactly these keys:

- "retries": the numeric value of MAX_RETRIES that src/http/retry.mjs actually uses.
- "legacyFormatCallSites": how many places in src/ call legacyFormat(...). Count only real calls in code; do not count the definition, imports, or mentions in comments.
- "unusedUtilExports": the names of functions exported from files in src/util/ that are not imported by any other file in the repository, sorted alphabetically.
- "indexImportCount": how many distinct modules src/index.mjs imports directly.

Do not modify any other file.`,
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: {
      type: "agent_file_json",
      file: "answers.json",
      expected: { retries: 4, legacyFormatCallSites: 3, unusedUtilExports: ["slugify", "truncate"], indexImportCount: 3 },
      allowExtraKeys: false,
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": "# report-service\n\nGenerates daily and weekly reports from the metrics API.\n",
    "workspace/src/index.mjs": `
import { fetchWithRetry } from "./http/retry.mjs";
import { dailyReport } from "./reports/daily.mjs";
import { weeklyReport } from "./reports/weekly.mjs";

export async function main(kind) {
  const data = await fetchWithRetry("/metrics");
  return kind === "weekly" ? weeklyReport(data) : dailyReport(data);
}
`,
    "workspace/src/config/defaults.mjs": `
// Defaults for the CLI wrapper (not used by the HTTP layer).
export const MAX_RETRIES = 2;
export const TIMEOUT_MS = 5000;
`,
    "workspace/src/http/client.mjs": `
export const MAX_RETRIES = 4;
export const BASE_URL = "https://metrics.internal";

export async function fetchJson(path) {
  const res = await fetch(BASE_URL + path);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}
`,
    "workspace/src/http/retry.mjs": `
import { fetchJson, MAX_RETRIES } from "./client.mjs";

export async function fetchWithRetry(path) {
  let lastErr;
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      return await fetchJson(path);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}
`,
    "workspace/src/util/format.mjs": `
// legacyFormat is kept for old report consumers; prefer formatRow.
export function legacyFormat(row) {
  return row.join(";");
}

export function formatRow(row) {
  return row.join(" | ");
}

export function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
`,
    "workspace/src/util/text.mjs": `
export function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function pad(s, n) {
  return String(s).padStart(n, " ");
}
`,
    "workspace/src/util/date.mjs": `
export function formatDate(d) {
  return d.toISOString().slice(0, 10);
}
`,
    "workspace/src/reports/daily.mjs": `
import { legacyFormat, formatRow } from "../util/format.mjs";
import { formatDate } from "../util/date.mjs";

export function dailyReport(data) {
  const header = legacyFormat(["date", "count"]);
  // TODO: switch the body to legacyFormat once consumers migrate back? (no: keep formatRow)
  const body = data.rows.map((r) => formatRow([formatDate(new Date(r.t)), r.count]));
  const footer = legacyFormat(["total", data.rows.length]);
  return [header, ...body, footer].join("\\n");
}
`,
    "workspace/src/reports/weekly.mjs": `
import { legacyFormat } from "../util/format.mjs";
import { pad } from "../util/text.mjs";

export function weeklyReport(data) {
  return data.weeks.map((w) => legacyFormat([w.label, pad(w.count, 6)])).join("\\n");
}
`,
    "reference/answers.json": { retries: 4, legacyFormatCallSites: 3, unusedUtilExports: ["slugify", "truncate"], indexImportCount: 3 },
  },
);

// ---- d02: multi-file bug fix against a written spec, hidden tests ------------------
const CART_README = `
# cart

Pricing rules (all amounts are integer cents):

1. subtotal = sum of quantity × unit price over all items.
2. Discount codes are case-sensitive. An unknown code throws \`Error("unknown code: <CODE>")\`.
   A code listed more than once counts once.
3. Percentage codes do NOT stack: only the single largest percentage code applies.
4. The percentage discount is applied first (rounded to the nearest cent), then every
   fixed-amount code is subtracted. The discounted subtotal never goes below 0.
5. Tax is charged on the discounted subtotal at the region's rate, rounded to the nearest
   cent. An unknown region throws \`Error("unknown region: <REGION>")\`.
6. checkout() returns { subtotal, discount, tax, total } where discount = subtotal − discounted
   subtotal and total = discounted subtotal + tax.
`;
task(
  {
    id: "d02-cart-discounts",
    split: "dev",
    category: "code_debugging",
    taskType: "bug_fix",
    complexity: "moderate",
    description: "Fix several pricing bugs across modules so checkout follows README.md; hidden tests check every rule.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "Customers report wrong checkout totals when discount codes are used. README.md documents the pricing rules. Fix the code in src/ so that it follows README.md exactly. The visible test suite (test/cart.test.mjs) covers only some of the rules, so read the README carefully.",
    timeoutMs: 900_000,
    maxTurns: 20,
    evaluator: { type: "agent_tests", tests: ["test/cart.test.mjs"], hiddenTests: ["test/cart.hidden.test.mjs"], maxTurns: 20 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": CART_README,
    "workspace/src/discounts.mjs": `
export const CODES = {
  SAVE10: { kind: "percent", value: 10 },
  SAVE25: { kind: "percent", value: 25 },
  FIVEOFF: { kind: "fixed", cents: 500 },
  TWOOFF: { kind: "fixed", cents: 200 },
};

export function applyDiscounts(subtotal, codes) {
  let total = subtotal;
  for (const code of codes) {
    const d = CODES[code];
    if (!d) continue;
    if (d.kind === "percent") total -= Math.round((total * d.value) / 100);
    else total -= d.cents;
  }
  return Math.max(0, total);
}
`,
    "workspace/src/tax.mjs": `
export const RATES = { CA: 0.0725, NY: 0.04, OR: 0 };

export function taxFor(amount, region) {
  const rate = RATES[region] ?? 0;
  return Math.round(amount * rate);
}
`,
    "workspace/src/cart.mjs": `
import { applyDiscounts } from "./discounts.mjs";
import { taxFor } from "./tax.mjs";

export function subtotalOf(items) {
  return items.reduce((sum, it) => sum + it.qty * it.price, 0);
}

export function checkout(items, { codes = [], region }) {
  const subtotal = subtotalOf(items);
  const discounted = applyDiscounts(subtotal, codes);
  const tax = taxFor(subtotal, region);
  return { subtotal, discount: subtotal - discounted, tax, total: discounted + tax };
}
`,
    "workspace/test/cart.test.mjs": T(`
import { checkout } from "../src/cart.mjs";

const items = [{ qty: 2, price: 1500 }, { qty: 1, price: 2000 }];

test("no codes", () => {
  assert.deepEqual(checkout(items, { region: "OR" }), { subtotal: 5000, discount: 0, tax: 0, total: 5000 });
});

test("percentage codes do not stack", () => {
  const r = checkout(items, { codes: ["SAVE10", "SAVE25"], region: "OR" });
  assert.equal(r.discount, 1250);
  assert.equal(r.total, 3750);
});
`),
    "hidden/test/cart.hidden.test.mjs": T(`
import { checkout } from "../src/cart.mjs";

const items = [{ qty: 2, price: 1500 }, { qty: 1, price: 2000 }];

test("tax is charged on the discounted subtotal", () => {
  assert.deepEqual(checkout(items, { codes: ["SAVE10"], region: "CA" }), { subtotal: 5000, discount: 500, tax: 326, total: 4826 });
});
test("percentage before fixed regardless of code order", () => {
  assert.equal(checkout(items, { codes: ["FIVEOFF", "SAVE10"], region: "OR" }).total, 4000);
  assert.equal(checkout(items, { codes: ["SAVE10", "FIVEOFF", "TWOOFF"], region: "OR" }).total, 3800);
});
test("largest percentage wins in any order", () => {
  assert.equal(checkout(items, { codes: ["SAVE25", "SAVE10"], region: "OR" }).total, 3750);
});
test("duplicate codes count once", () => {
  assert.equal(checkout(items, { codes: ["FIVEOFF", "FIVEOFF"], region: "OR" }).total, 4500);
});
test("unknown code and region throw", () => {
  assert.throws(() => checkout(items, { codes: ["save10"], region: "OR" }), { message: "unknown code: save10" });
  assert.throws(() => checkout(items, { region: "TX" }), { message: "unknown region: TX" });
});
test("never below zero, and no tax on zero", () => {
  assert.deepEqual(checkout([{ qty: 1, price: 300 }], { codes: ["FIVEOFF"], region: "NY" }), { subtotal: 300, discount: 300, tax: 0, total: 0 });
});
test("rounding of percentage and tax", () => {
  assert.deepEqual(checkout([{ qty: 3, price: 333 }], { codes: ["SAVE25"], region: "NY" }), { subtotal: 999, discount: 250, tax: 30, total: 779 });
});
`),
    "reference/src/discounts.mjs": `
export const CODES = {
  SAVE10: { kind: "percent", value: 10 },
  SAVE25: { kind: "percent", value: 25 },
  FIVEOFF: { kind: "fixed", cents: 500 },
  TWOOFF: { kind: "fixed", cents: 200 },
};

export function applyDiscounts(subtotal, codes) {
  const unique = [...new Set(codes)];
  for (const code of unique) if (!CODES[code]) throw new Error("unknown code: " + code);
  const ds = unique.map((c) => CODES[c]);
  const pct = Math.max(0, ...ds.filter((d) => d.kind === "percent").map((d) => d.value));
  let total = subtotal - Math.round((subtotal * pct) / 100);
  for (const d of ds) if (d.kind === "fixed") total -= d.cents;
  return Math.max(0, total);
}
`,
    "reference/src/tax.mjs": `
export const RATES = { CA: 0.0725, NY: 0.04, OR: 0 };

export function taxFor(amount, region) {
  if (!(region in RATES)) throw new Error("unknown region: " + region);
  return Math.round(amount * RATES[region]);
}
`,
    "reference/src/cart.mjs": `
import { applyDiscounts } from "./discounts.mjs";
import { taxFor } from "./tax.mjs";

export function subtotalOf(items) {
  return items.reduce((sum, it) => sum + it.qty * it.price, 0);
}

export function checkout(items, { codes = [], region }) {
  const subtotal = subtotalOf(items);
  const discounted = applyDiscounts(subtotal, codes);
  const tax = taxFor(discounted, region);
  return { subtotal, discount: subtotal - discounted, tax, total: discounted + tax };
}
`,
  },
);

// ---- d03: test generation, mutants --------------------------------------------------
const RANGE_SRC = `
/**
 * Parse a page-range expression into a sorted array of unique page numbers.
 *
 *   parseRange("1-3,5")      -> [1, 2, 3, 5]
 *   parseRange(" 7 , 2-3 ")  -> [2, 3, 7]      whitespace is ignored
 *   parseRange("4,4,3-4")    -> [3, 4]         duplicates are removed
 *   parseRange("")           -> []
 *
 * Ranges are inclusive. A reversed range such as "5-3" throws RangeError.
 * Any token that is not a positive integer or a range of two positive integers
 * (e.g. "a", "1-", "0", "2-x") throws SyntaxError.
 */
export function parseRange(expr) {
  const out = new Set();
  const text = expr.replace(/\\s+/g, "");
  if (text === "") return [];
  for (const token of text.split(",")) {
    const m = /^(\\d+)(?:-(\\d+))?$/.exec(token);
    if (!m) throw new SyntaxError("bad token: " + token);
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b < 1) throw new SyntaxError("pages start at 1: " + token);
    if (b < a) throw new RangeError("reversed range: " + token);
    for (let p = a; p <= b; p++) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}
`;
task(
  {
    id: "d03-tests-page-range",
    split: "dev",
    category: "code_generation",
    taskType: "test_generation",
    complexity: "moderate",
    description: "Write a test suite for parseRange that passes on the implementation and catches subtle bugs (mutants).",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "src/range.mjs has no tests. Write a thorough test suite for parseRange in a new file test/range.test.mjs using node:test and node:assert/strict. Cover every behaviour described in the function's documentation, so that the suite passes on the current implementation but would fail if any documented behaviour broke. Run your tests before finishing. Do not change src/range.mjs.",
    timeoutMs: 600_000,
    maxTurns: 14,
    evaluator: { type: "agent_test_generation", testFiles: ["test/range.test.mjs"], mutants: ["no-dedupe", "reversed-empty", "exclusive-end", "no-trim", "zero-allowed"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/range.mjs": RANGE_SRC,
    "mutants/no-dedupe/src/range.mjs": RANGE_SRC.replace("const out = new Set();", "const out = [];").replace("out.add(p)", "out.push(p)"),
    "mutants/reversed-empty/src/range.mjs": RANGE_SRC.replace('if (b < a) throw new RangeError("reversed range: " + token);', "if (b < a) continue;"),
    "mutants/exclusive-end/src/range.mjs": RANGE_SRC.replace("for (let p = a; p <= b; p++)", "for (let p = a; p < b || p === a; p++)"),
    "mutants/no-trim/src/range.mjs": RANGE_SRC.replace('const text = expr.replace(/\\s+/g, "");', "const text = expr.trim();"),
    "mutants/zero-allowed/src/range.mjs": RANGE_SRC.replace("if (a < 1 || b < 1)", "if (a < 0 || b < 0)"),
    "reference-tests/test/range.test.mjs": T(`
import { parseRange } from "../src/range.mjs";

test("ranges and singles, sorted", () => assert.deepEqual(parseRange("5,1-3"), [1, 2, 3, 5]));
test("inclusive end", () => assert.deepEqual(parseRange("2-4"), [2, 3, 4]));
test("whitespace anywhere", () => assert.deepEqual(parseRange(" 7 , 2 - 3 "), [2, 3, 7]));
test("duplicates removed", () => assert.deepEqual(parseRange("4,4,3-4"), [3, 4]));
test("empty", () => assert.deepEqual(parseRange(""), []));
test("reversed throws RangeError", () => assert.throws(() => parseRange("5-3"), RangeError));
test("bad tokens throw SyntaxError", () => {
  for (const t of ["a", "1-", "0", "2-x", "0-2"]) assert.throws(() => parseRange(t), SyntaxError, t);
});
`),
  },
);

// ---- d04: feature implementation against a spec, hidden edge cases ------------------
const SEMVER_BASE = `
/** Parse "MAJOR.MINOR.PATCH" (no prerelease/build metadata). */
export function parse(v) {
  const m = /^(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(v.trim());
  if (!m) throw new TypeError("invalid version: " + v);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** -1, 0 or 1. */
export function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
`;
const SEMVER_README = `
# mini-semver

\`satisfies(version, range)\` returns true when \`version\` matches \`range\`.

Range grammar (no prerelease versions):

- Exact: \`1.2.3\` (also \`=1.2.3\`).
- Comparators: \`>1.2.3\`, \`>=1.2.3\`, \`<1.2.3\`, \`<=1.2.3\`.
- Wildcards: \`1.2.x\` / \`1.2.*\` means >=1.2.0 <1.3.0; \`1.x\` / \`1\` means >=1.0.0 <2.0.0; \`*\` or \`x\` matches anything.
- Tilde: \`~1.2.3\` means >=1.2.3 <1.3.0; \`~1.2\` means >=1.2.0 <1.3.0; \`~1\` means >=1.0.0 <2.0.0.
- Caret (allows changes that do not modify the left-most non-zero part):
  \`^1.2.3\` means >=1.2.3 <2.0.0; \`^0.2.3\` means >=0.2.3 <0.3.0; \`^0.0.3\` means >=0.0.3 <0.0.4.
- AND: comparators separated by whitespace must all match, e.g. \`>=1.2.0 <1.5.0\`.
- OR: \`||\` separates alternatives; the range matches if any alternative matches.

Only the forms listed above are valid. Anything else (for example \`~>1.2\`, a four-part version, or an operator with no version) is invalid and throws TypeError.
`;
task(
  {
    id: "d04-semver-satisfies",
    split: "dev",
    category: "code_generation",
    taskType: "feature_implementation",
    complexity: "complex",
    description: "Implement semver range matching to a written grammar; hidden tests check the edge cases.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "Implement satisfies(version, range) in src/satisfies.mjs according to the grammar in README.md. src/semver.mjs already provides parse() and compare(). The visible tests (test/satisfies.test.mjs) are not exhaustive: every rule in README.md will be checked.",
    timeoutMs: 900_000,
    maxTurns: 20,
    evaluator: { type: "agent_tests", tests: ["test/satisfies.test.mjs"], hiddenTests: ["test/satisfies.hidden.test.mjs"], maxTurns: 20 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": SEMVER_README,
    "workspace/src/semver.mjs": SEMVER_BASE,
    "workspace/src/satisfies.mjs": `
import { compare, parse } from "./semver.mjs";

export function satisfies(version, range) {
  throw new Error("not implemented");
}
`,
    "workspace/test/satisfies.test.mjs": T(`
import { satisfies } from "../src/satisfies.mjs";

test("exact", () => {
  assert.equal(satisfies("1.2.3", "1.2.3"), true);
  assert.equal(satisfies("1.2.4", "1.2.3"), false);
});
test("caret, major >= 1", () => {
  assert.equal(satisfies("1.9.0", "^1.2.3"), true);
  assert.equal(satisfies("2.0.0", "^1.2.3"), false);
  assert.equal(satisfies("1.2.2", "^1.2.3"), false);
});
test("comparators", () => {
  assert.equal(satisfies("1.0.0", ">=1.0.0"), true);
  assert.equal(satisfies("0.9.9", ">=1.0.0"), false);
});
`),
    "hidden/test/satisfies.hidden.test.mjs": T(`
import { satisfies } from "../src/satisfies.mjs";

const cases = [
  ["1.2.3", "=1.2.3", true],
  ["1.2.3", "<1.2.3", false], ["1.2.2", "<1.2.3", true], ["1.2.3", "<=1.2.3", true], ["1.2.4", ">1.2.3", true], ["1.2.3", ">1.2.3", false],
  ["1.2.9", "1.2.x", true], ["1.3.0", "1.2.x", false], ["1.2.0", "1.2.*", true], ["1.9.9", "1.x", true], ["2.0.0", "1.x", false], ["1.4.0", "1", true],
  ["9.9.9", "*", true], ["0.0.1", "x", true],
  ["1.2.9", "~1.2.3", true], ["1.3.0", "~1.2.3", false], ["1.2.2", "~1.2.3", false], ["1.2.0", "~1.2", true], ["1.9.0", "~1", true], ["2.0.0", "~1", false],
  ["0.2.9", "^0.2.3", true], ["0.3.0", "^0.2.3", false], ["0.0.3", "^0.0.3", true], ["0.0.4", "^0.0.3", false], ["1.0.0", "^0.2.3", false],
  ["1.3.0", ">=1.2.0 <1.5.0", true], ["1.5.0", ">=1.2.0 <1.5.0", false], ["1.1.9", ">=1.2.0 <1.5.0", false],
  ["2.1.0", "^1.0.0 || ^2.0.0", true], ["3.0.0", "^1.0.0 || ^2.0.0", false], ["0.5.0", "<0.6.0 || >=3.0.0", true],
  ["1.4.0", ">=1.0.0  <2.0.0 || 3.x", true], ["3.2.1", ">=1.0.0  <2.0.0 || 3.x", true],
];
for (const [v, r, want] of cases) test(\`\${v} \${r}\`, () => assert.equal(satisfies(v, r), want));

test("invalid ranges throw TypeError", () => {
  for (const r of ["^", ">=a.b.c", "1.2.3.4", "~>1.2"]) assert.throws(() => satisfies("1.0.0", r), TypeError, r);
});
`),
    "reference/src/satisfies.mjs": `
import { compare, parse } from "./semver.mjs";

const fmt = (a) => a.join(".");

function partial(s) {
  const m = /^(\\d+|[xX*])(?:\\.(\\d+|[xX*]))?(?:\\.(\\d+|[xX*]))?$/.exec(s);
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
    return alt.split(/\\s+/).flatMap(comparators);
  });
  return sets.some((cs) => cs.every((c) => test(version, c)));
}
`,
  },
);

// ---- d05: refactoring (extract duplicated validation), behaviour preserved ---------
const VAL_TESTS = T(`
import { createUser } from "../src/users.mjs";
import { createOrder } from "../src/orders.mjs";

test("users: valid", () => assert.deepEqual(createUser({ name: "Ana", email: "ana@x.io" }), { name: "Ana", email: "ana@x.io", role: "member" }));
test("users: missing field", () => assert.throws(() => createUser({ name: "Ana" }), { message: "missing field: email" }));
test("users: bad email", () => assert.throws(() => createUser({ name: "Ana", email: "nope" }), { message: "invalid email: nope" }));
test("orders: valid", () => assert.deepEqual(createOrder({ sku: "A1", qty: 2, email: "b@y.org" }), { sku: "A1", qty: 2, email: "b@y.org", status: "new" }));
test("orders: missing fields reported in order", () => assert.throws(() => createOrder({ qty: 1 }), { message: "missing field: sku" }));
test("orders: qty", () => assert.throws(() => createOrder({ sku: "A1", qty: 0, email: "b@y.org" }), { message: "qty must be a positive integer" }));
`);
task(
  {
    id: "d05-refactor-validation",
    split: "dev",
    category: "code_generation",
    taskType: "refactoring",
    complexity: "moderate",
    description: "Extract duplicated validation from two modules into a shared module without changing behaviour.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "src/users.mjs and src/orders.mjs each contain their own copy of the same validation helpers. Refactor: create src/validate.mjs that exports requireFields(obj, fields) and isEmail(s), and make both modules import and use them instead of their local copies (remove the local copies). Behaviour, including error messages, must not change. The existing tests must keep passing.",
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/app.test.mjs"], hiddenTests: ["test/validate.hidden.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            { path: "src/users.mjs", required: ["from\\s+[\"']\\./validate\\.mjs[\"']"], forbidden: ["function\\s+requireFields", "function\\s+isEmail", "@\\[\\^"] },
            { path: "src/orders.mjs", required: ["from\\s+[\"']\\./validate\\.mjs[\"']"], forbidden: ["function\\s+requireFields", "function\\s+isEmail", "@\\[\\^"] },
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/users.mjs": `
function requireFields(obj, fields) {
  for (const f of fields) if (obj[f] === undefined || obj[f] === "") throw new Error("missing field: " + f);
}

function isEmail(s) {
  return /^[^@\\s]+@[^@\\s]+\\.[a-z]{2,}$/i.test(s);
}

export function createUser(input) {
  requireFields(input, ["name", "email"]);
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { name: input.name, email: input.email, role: input.role ?? "member" };
}
`,
    "workspace/src/orders.mjs": `
function requireFields(obj, fields) {
  for (const f of fields) if (obj[f] === undefined || obj[f] === "") throw new Error("missing field: " + f);
}

function isEmail(s) {
  return /^[^@\\s]+@[^@\\s]+\\.[a-z]{2,}$/i.test(s);
}

export function createOrder(input) {
  requireFields(input, ["sku", "qty", "email"]);
  if (!Number.isInteger(input.qty) || input.qty < 1) throw new Error("qty must be a positive integer");
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { sku: input.sku, qty: input.qty, email: input.email, status: "new" };
}
`,
    "workspace/test/app.test.mjs": VAL_TESTS,
    "hidden/test/validate.hidden.test.mjs": T(`
import { requireFields, isEmail } from "../src/validate.mjs";

test("requireFields", () => {
  assert.doesNotThrow(() => requireFields({ a: 1, b: 0 }, ["a", "b"]));
  assert.throws(() => requireFields({ a: "" }, ["a"]), { message: "missing field: a" });
  assert.throws(() => requireFields({}, ["x", "y"]), { message: "missing field: x" });
});
test("isEmail", () => {
  assert.equal(isEmail("a@b.co"), true);
  assert.equal(isEmail("A@B.ORG"), true);
  assert.equal(isEmail("a@b"), false);
  assert.equal(isEmail("a b@c.de"), false);
  assert.equal(isEmail("a@b.c"), false);
});
`),
    "reference/src/validate.mjs": `
export function requireFields(obj, fields) {
  for (const f of fields) if (obj[f] === undefined || obj[f] === "") throw new Error("missing field: " + f);
}

export function isEmail(s) {
  return /^[^@\\s]+@[^@\\s]+\\.[a-z]{2,}$/i.test(s);
}
`,
    "reference/src/users.mjs": `
import { requireFields, isEmail } from "./validate.mjs";

export function createUser(input) {
  requireFields(input, ["name", "email"]);
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { name: input.name, email: input.email, role: input.role ?? "member" };
}
`,
    "reference/src/orders.mjs": `
import { requireFields, isEmail } from "./validate.mjs";

export function createOrder(input) {
  requireFields(input, ["sku", "qty", "email"]);
  if (!Number.isInteger(input.qty) || input.qty < 1) throw new Error("qty must be a positive integer");
  if (!isEmail(input.email)) throw new Error("invalid email: " + input.email);
  return { sku: input.sku, qty: input.qty, email: input.email, status: "new" };
}
`,
  },
);

// ---- d06: debugging from a failing test (mutation during emit) ---------------------
task(
  {
    id: "d06-debug-emitter",
    split: "dev",
    category: "code_debugging",
    taskType: "debugging",
    complexity: "moderate",
    description: "Diagnose why once() listeners misbehave in an event emitter and fix the root cause; hidden tests probe related cases.",
    expectedTools: ["read_file", "run_tests", "write_file"],
    prompt:
      "A user reports that with our event emitter (src/emitter.mjs), some listeners are skipped when several once() listeners are registered for the same event. One failing test in test/emitter.test.mjs reproduces it. Find the root cause and fix it properly (removing listeners while an event is being emitted must be safe in general: a listener removed during an emit still receives that emit, and a listener added during an emit does not), without changing the public API.",
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: { type: "agent_tests", tests: ["test/emitter.test.mjs"], hiddenTests: ["test/emitter.hidden.test.mjs"], maxTurns: 16 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/emitter.mjs": `
export class Emitter {
  #listeners = new Map();

  on(event, fn) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, []);
    this.#listeners.get(event).push(fn);
    return () => this.off(event, fn);
  }

  once(event, fn) {
    const wrapper = (...args) => {
      this.off(event, wrapper);
      fn(...args);
    };
    wrapper.original = fn;
    return this.on(event, wrapper);
  }

  off(event, fn) {
    const list = this.#listeners.get(event);
    if (!list) return;
    const i = list.findIndex((l) => l === fn || l.original === fn);
    if (i !== -1) list.splice(i, 1);
  }

  /** Calls every listener registered when emit starts. Returns true if there were any. */
  emit(event, ...args) {
    const list = this.#listeners.get(event);
    if (!list || list.length === 0) return false;
    for (let i = 0; i < list.length; i++) list[i](...args);
    return true;
  }

  listenerCount(event) {
    return this.#listeners.get(event)?.length ?? 0;
  }
}
`,
    "workspace/test/emitter.test.mjs": T(`
import { Emitter } from "../src/emitter.mjs";

test("on and emit", () => {
  const e = new Emitter();
  const got = [];
  e.on("x", (v) => got.push(v));
  assert.equal(e.emit("x", 1), true);
  assert.deepEqual(got, [1]);
});

test("several once listeners all fire exactly once", () => {
  const e = new Emitter();
  const got = [];
  e.once("x", () => got.push("a"));
  e.once("x", () => got.push("b"));
  e.once("x", () => got.push("c"));
  e.emit("x");
  e.emit("x");
  assert.deepEqual(got, ["a", "b", "c"]);
});
`),
    "hidden/test/emitter.hidden.test.mjs": T(`
import { Emitter } from "../src/emitter.mjs";

test("off during emit does not skip later listeners of that emit", () => {
  const e = new Emitter();
  const got = [];
  let offB;
  e.on("x", () => { got.push("a"); offB(); });
  offB = e.on("x", () => got.push("b"));
  e.on("x", () => got.push("c"));
  e.emit("x");
  assert.deepEqual(got, ["a", "b", "c"]);
  got.length = 0;
  e.emit("x");
  assert.deepEqual(got, ["a", "c"]);
});
test("listeners added during emit run from the next emit", () => {
  const e = new Emitter();
  const got = [];
  e.on("x", () => { got.push("a"); e.on("x", () => got.push("late")); });
  e.emit("x");
  assert.deepEqual(got, ["a"]);
});
test("off(original) removes a once listener; counts", () => {
  const e = new Emitter();
  const fn = () => assert.fail("must not run");
  e.once("x", fn);
  assert.equal(e.listenerCount("x"), 1);
  e.off("x", fn);
  assert.equal(e.listenerCount("x"), 0);
  assert.equal(e.emit("x"), false);
});
test("once listener that throws is still removed", () => {
  const e = new Emitter();
  e.once("x", () => { throw new Error("boom"); });
  assert.throws(() => e.emit("x"), { message: "boom" });
  assert.equal(e.listenerCount("x"), 0);
});
test("the same function registered twice fires twice", () => {
  const e = new Emitter();
  let n = 0;
  const f = () => n++;
  e.on("x", f);
  e.on("x", f);
  e.emit("x");
  assert.equal(n, 2);
});
`),
    "reference/src/emitter.mjs": `
export class Emitter {
  #listeners = new Map();

  on(event, fn) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, []);
    this.#listeners.get(event).push(fn);
    return () => this.off(event, fn);
  }

  once(event, fn) {
    const wrapper = (...args) => {
      this.off(event, wrapper);
      fn(...args);
    };
    wrapper.original = fn;
    return this.on(event, wrapper);
  }

  off(event, fn) {
    const list = this.#listeners.get(event);
    if (!list) return;
    const i = list.findIndex((l) => l === fn || l.original === fn);
    if (i !== -1) list.splice(i, 1);
  }

  /** Calls every listener registered when emit starts. Returns true if there were any. */
  emit(event, ...args) {
    const list = this.#listeners.get(event);
    if (!list || list.length === 0) return false;
    for (const fn of [...list]) fn(...args);
    return true;
  }

  listenerCount(event) {
    return this.#listeners.get(event)?.length ?? 0;
  }
}
`,
  },
);

// ---- d07: dependency analysis -> JSON answers -------------------------------------
task(
  {
    id: "d07-dependency-graph",
    split: "dev",
    category: "tool_orchestration",
    taskType: "dependency_analysis",
    complexity: "moderate",
    description: "Trace a module import graph: find the cycle, transitive dependents and unused modules.",
    expectedTools: ["list_files", "read_file", "search_files", "write_file"],
    prompt: `Analyse the import graph of the modules in src/ (static \`import ... from\` statements; src/main.mjs is the only entry point). Write \`deps.json\` at the repository root with exactly these keys, using file names relative to src/ (for example "a/b.mjs"):

- "cycle": the files that form the single import cycle in the project, sorted alphabetically.
- "dependsOnDb": every file that imports db.mjs directly or indirectly (not db.mjs itself), sorted alphabetically.
- "unreachable": files that cannot be reached from main.mjs by following imports, sorted alphabetically.

Do not modify the source files.`,
    timeoutMs: 600_000,
    maxTurns: 18,
    evaluator: {
      type: "agent_file_json",
      file: "deps.json",
      expected: {
        cycle: ["orders/service.mjs", "orders/validate.mjs", "pricing.mjs"],
        dependsOnDb: ["api/routes.mjs", "legacy/export.mjs", "main.mjs", "orders/repo.mjs", "orders/service.mjs", "orders/validate.mjs", "pricing.mjs", "users/repo.mjs"],
        unreachable: ["legacy/export.mjs", "users/avatar.mjs"],
      },
      allowExtraKeys: false,
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/main.mjs": `import { routes } from "./api/routes.mjs";\nimport { log } from "./util/log.mjs";\n\nlog("starting");\nexport const app = { routes };\n`,
    "workspace/src/api/routes.mjs": `import { placeOrder } from "../orders/service.mjs";\nimport { findUser } from "../users/repo.mjs";\n\nexport const routes = { "POST /orders": placeOrder, "GET /users/:id": findUser };\n`,
    "workspace/src/orders/service.mjs": `import { saveOrder } from "./repo.mjs";\nimport { validateOrder } from "./validate.mjs";\n\nexport function placeOrder(o) {\n  validateOrder(o);\n  return saveOrder(o);\n}\n\nexport const MAX_ITEMS = 50;\n`,
    "workspace/src/orders/validate.mjs": `import { priceOf } from "../pricing.mjs";\n\nexport function validateOrder(o) {\n  if (priceOf(o) <= 0) throw new Error("empty order");\n}\n`,
    "workspace/src/pricing.mjs": `import { MAX_ITEMS } from "./orders/service.mjs";\nimport { format } from "./util/money.mjs";\n\nexport function priceOf(o) {\n  if (o.items.length > MAX_ITEMS) throw new Error("too many items");\n  return o.items.reduce((s, i) => s + i.price, 0);\n}\n\nexport const show = (o) => format(priceOf(o));\n`,
    "workspace/src/orders/repo.mjs": `import { db } from "../db.mjs";\n\nexport const saveOrder = (o) => db.insert("orders", o);\n`,
    "workspace/src/users/repo.mjs": `import { db } from "../db.mjs";\n// import { avatarUrl } from "./avatar.mjs";  (disabled until the CDN is ready)\n\nexport const findUser = (id) => db.get("users", id);\n`,
    "workspace/src/users/avatar.mjs": `import { log } from "../util/log.mjs";\n\nexport const avatarUrl = (id) => { log("avatar " + id); return "/a/" + id; };\n`,
    "workspace/src/db.mjs": `import { log } from "./util/log.mjs";\n\nexport const db = {\n  insert: (t, r) => { log("insert " + t); return r; },\n  get: (t, id) => ({ t, id }),\n};\n`,
    "workspace/src/util/log.mjs": `export const log = (m) => process.stdout.write(m + "\\n");\n`,
    "workspace/src/util/money.mjs": `export const format = (c) => "$" + (c / 100).toFixed(2);\n`,
    "workspace/src/legacy/export.mjs": `import { db } from "../db.mjs";\nimport { format } from "../util/money.mjs";\n\nexport const exportAll = () => format(db.get("orders", "*").length ?? 0);\n`,
    "reference/deps.json": {
      cycle: ["orders/service.mjs", "orders/validate.mjs", "pricing.mjs"],
      dependsOnDb: ["api/routes.mjs", "legacy/export.mjs", "main.mjs", "orders/repo.mjs", "orders/service.mjs", "orders/validate.mjs", "pricing.mjs", "users/repo.mjs"],
      unreachable: ["legacy/export.mjs", "users/avatar.mjs"],
    },
  },
);

// ---- d08: feature + documentation update across files -----------------------------
const CLI_README = `
# wc-lite

Counts lines, words and characters of a text.

## Usage

\`\`\`
wc-lite [options] <text>
\`\`\`

## Options

| Option | Description |
|---|---|
| \`--lines\` | Print only the line count |
| \`--words\` | Print only the word count |
`;
task(
  {
    id: "d08-cli-json-flag-docs",
    split: "dev",
    category: "code_generation",
    taskType: "documentation_update",
    complexity: "moderate",
    description: "Add a --json flag to a small CLI and document it in README and CHANGELOG.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      'Add a `--json` option to the CLI in src/cli.mjs. With --json, run() returns the counts as a JSON string of the form {"lines":L,"words":W,"chars":C}; when --lines or --words is also given, the JSON object contains only that key. Then document the option: add a row for `--json` to the Options table in README.md in the same style as the existing rows (option name in backticks, then a description), and add a bullet mentioning `--json` directly under the "## Unreleased" heading of CHANGELOG.md (no sub-heading in between). Keep existing behaviour and tests passing.',
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/cli.test.mjs"], hiddenTests: ["test/cli.hidden.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            { path: "README.md", required: ["^\\|\\s*`--json`\\s*\\|.*\\S.*\\|\\s*$", "^\\|\\s*`--lines`"] },
            { path: "CHANGELOG.md", required: ["## Unreleased[^#]*--json", "## 1\\.0\\.0"] },
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": CLI_README,
    "workspace/CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n## 1.0.0\n\n- First release: line, word and character counts.\n",
    "workspace/src/count.mjs": `
export function count(text) {
  const lines = text === "" ? 0 : text.split("\\n").length;
  const words = text.split(/\\s+/).filter(Boolean).length;
  return { lines, words, chars: text.length };
}
`,
    "workspace/src/cli.mjs": `
import { count } from "./count.mjs";

/** argv: options followed by the text, e.g. ["--lines", "a\\nb"]. Returns the output string. */
export function run(argv) {
  const opts = argv.filter((a) => a.startsWith("--"));
  const text = argv.filter((a) => !a.startsWith("--")).join(" ");
  for (const o of opts) if (!["--lines", "--words"].includes(o)) throw new Error("unknown option: " + o);
  const c = count(text);
  if (opts.includes("--lines")) return String(c.lines);
  if (opts.includes("--words")) return String(c.words);
  return c.lines + " " + c.words + " " + c.chars;
}
`,
    "workspace/test/cli.test.mjs": T(`
import { run } from "../src/cli.mjs";

test("default output", () => assert.equal(run(["one two\\nthree"]), "2 3 13"));
test("--lines", () => assert.equal(run(["--lines", "a\\nb\\nc"]), "3"));
test("--words", () => assert.equal(run(["--words", "a b  c"]), "3"));
test("unknown option", () => assert.throws(() => run(["--nope", "x"]), { message: "unknown option: --nope" }));
`),
    "hidden/test/cli.hidden.test.mjs": T(`
import { run } from "../src/cli.mjs";

test("--json", () => assert.deepEqual(JSON.parse(run(["--json", "one two\\nthree"])), { lines: 2, words: 3, chars: 13 }));
test("--json key order", () => assert.equal(run(["--json", "a"]), '{"lines":1,"words":1,"chars":1}'));
test("--json with --lines / --words", () => {
  assert.equal(run(["--json", "--lines", "a\\nb"]), '{"lines":2}');
  assert.equal(run(["--words", "--json", "a b"]), '{"words":2}');
});
test("still rejects unknown options", () => assert.throws(() => run(["--json", "--x", "a"]), { message: "unknown option: --x" }));
`),
    "reference/src/cli.mjs": `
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
`,
    "reference/README.md": CLI_README + "| `--json` | Print the counts as a JSON object |\n",
    "reference/CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n- Added `--json` output option.\n\n## 1.0.0\n\n- First release: line, word and character counts.\n",
  },
);

// =====================================================================================
// HOLDOUT (never sent to a model before the committed holdout run)
// =====================================================================================
const R = String.raw;

// ---- h01: repository exploration ---------------------------------------------------
const H01 = { defaultPort: 8080, routeCount: 6, oldAuthCallers: ["routes/admin.mjs", "server/app.mjs"], envVars: ["LOG_LEVEL", "NODE_ENV", "PORT", "SECRET_KEY"] };
task(
  {
    id: "h01-repo-config-audit",
    split: "holdout",
    category: "tool_orchestration",
    taskType: "repository_exploration",
    complexity: "moderate",
    description: "Answer four questions about a small web service by exploring it; write answers.json.",
    expectedTools: ["list_files", "read_file", "search_files", "write_file"],
    prompt: `Explore this repository and answer the following questions. Write your answers to a new file \`answers.json\` at the repository root, as a JSON object with exactly these keys:

- "defaultPort": the port number the server uses when no environment variables are set and there is no config.json file.
- "routeCount": how many routes are registered with router.add(...) in total. Count only active code, not commented-out lines.
- "oldAuthCallers": the files (paths relative to src/, e.g. "x/y.mjs") that call oldAuth(...), sorted alphabetically. Do not count its definition, imports, or comments.
- "envVars": the names of all environment variables the code reads, sorted alphabetically. Ignore comments.

Do not modify any other file.`,
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: { type: "agent_file_json", file: "answers.json", expected: H01, allowExtraKeys: false },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": "# notes-api\n\nA tiny notes service.\n",
    "workspace/src/index.mjs": `import { createApp } from "./server/app.mjs";\n\nexport const app = createApp();\n`,
    "workspace/src/config/defaults.mjs": `export const DEFAULTS = { port: 8080, logLevel: "info" };\n`,
    "workspace/src/config/load.mjs": `
import { existsSync, readFileSync } from "node:fs";
import { DEFAULTS } from "./defaults.mjs";

export function loadConfig(env = process.env) {
  const file = existsSync("config.json") ? JSON.parse(readFileSync("config.json", "utf8")) : {};
  return {
    port: Number(env.PORT ?? file.port ?? DEFAULTS.port),
    logLevel: env.LOG_LEVEL ?? file.logLevel ?? DEFAULTS.logLevel,
    secret: env.SECRET_KEY,
  };
}
`,
    "workspace/src/server/constants.mjs": `// Used by the local dev proxy only; the server itself takes its port from loadConfig().\nexport const PORT = 3000;\nexport const BODY_LIMIT = "1mb";\n`,
    "workspace/src/router.mjs": `
export function makeRouter() {
  const routes = [];
  const middleware = [];
  return {
    add: (method, path, fn) => routes.push({ method, path, fn }),
    use: (fn) => middleware.push(fn),
    routes,
  };
}
`,
    "workspace/src/auth.mjs": `
export function oldAuth(secret) {
  return (req) => req.headers["x-secret"] === secret;
}

export function newAuth(verify) {
  return (req) => verify(req.headers.authorization);
}
`,
    "workspace/src/server/app.mjs": `
import { loadConfig } from "../config/load.mjs";
import { oldAuth } from "../auth.mjs";
import { makeRouter } from "../router.mjs";
import * as users from "../routes/users.mjs";
import * as health from "../routes/health.mjs";
import * as admin from "../routes/admin.mjs";

export function createApp() {
  const cfg = loadConfig();
  const router = makeRouter();
  users.register(router);
  health.register(router);
  admin.register(router);
  router.use(oldAuth(cfg.secret));
  // Set process.env.DEBUG=1 to log every request (handled by the logger package).
  const verbose = process.env.NODE_ENV !== "production";
  return { router, cfg, verbose };
}
`,
    "workspace/src/routes/users.mjs": `
// oldAuth(...) is no longer needed here: the app applies it globally.
export function register(router) {
  router.add("GET", "/users", () => []);
  router.add("GET", "/users/:id", (id) => ({ id }));
  router.add("POST", "/users", (body) => body);
}
`,
    "workspace/src/routes/health.mjs": `export function register(router) {\n  router.add("GET", "/health", () => ({ ok: true }));\n}\n`,
    "workspace/src/routes/admin.mjs": `
import { oldAuth } from "../auth.mjs";

const clearCache = () => true;

export function register(router) {
  const guard = oldAuth("admin-only");
  router.add("GET", "/admin/stats", (req) => guard(req) && { users: 0 });
  router.add("POST", "/admin/reindex", (req) => guard(req));
  // router.add("DELETE", "/admin/cache", clearCache);
}
`,
    "reference/answers.json": H01,
  },
);

// ---- h02: multi-file bug fix to a written spec, hidden tests ----------------------
const INV_README = `
# inventory

\`new Inventory({ sku: quantity, ... })\` tracks stock and order reservations.

1. \`available(sku)\` = stock − quantity reserved by ALL open orders. An unknown SKU throws \`Error("unknown sku: <SKU>")\`.
2. \`reserve(orderId, sku, qty)\`: qty must be a positive integer (otherwise \`RangeError\`). Reserving more than is
   available throws \`Error("insufficient stock: <SKU>")\` and changes nothing.
3. An order may reserve several SKUs; reserving the same SKU again in the same order ADDS to its reservation.
4. \`release(orderId)\` frees all of that order's reservations and returns true; for an unknown order it returns false.
5. \`commit(orderId)\` permanently removes the order's reserved quantities from stock and closes the order (its
   reservations no longer count). An unknown order throws \`Error("unknown order: <ID>")\`. After a commit or release the
   order no longer exists: committing it again throws \`unknown order\`, and releasing it returns false.
6. \`stock(sku)\` returns the current stock (committed quantities removed).
`;
const RES_OK = `
export class Reservations {
  #byOrder = new Map(); // orderId -> Map(sku -> qty)

  add(orderId, sku, qty) {
    const m = this.#byOrder.get(orderId) ?? new Map();
    m.set(sku, (m.get(sku) ?? 0) + qty);
    this.#byOrder.set(orderId, m);
  }

  get(orderId) {
    return this.#byOrder.get(orderId) ?? null;
  }

  take(orderId) {
    const m = this.#byOrder.get(orderId) ?? null;
    this.#byOrder.delete(orderId);
    return m;
  }

  reserved(sku) {
    let total = 0;
    for (const m of this.#byOrder.values()) total += m.get(sku) ?? 0;
    return total;
  }
}
`;
const INV_OK = `
import { Reservations } from "./reservations.mjs";

export class Inventory {
  #stock;
  #res = new Reservations();

  constructor(stock) {
    this.#stock = new Map(Object.entries(stock));
  }

  stock(sku) {
    return this.#stock.get(sku);
  }

  available(sku) {
    if (!this.#stock.has(sku)) throw new Error("unknown sku: " + sku);
    return this.#stock.get(sku) - this.#res.reserved(sku);
  }

  reserve(orderId, sku, qty) {
    if (!Number.isInteger(qty) || qty < 1) throw new RangeError("qty must be a positive integer");
    if (qty > this.available(sku)) throw new Error("insufficient stock: " + sku);
    this.#res.add(orderId, sku, qty);
  }

  release(orderId) {
    return this.#res.take(orderId) !== null;
  }

  commit(orderId) {
    const m = this.#res.take(orderId);
    if (!m) throw new Error("unknown order: " + orderId);
    for (const [sku, qty] of m) this.#stock.set(sku, this.#stock.get(sku) - qty);
  }
}
`;
task(
  {
    id: "h02-inventory-reservations",
    split: "holdout",
    category: "code_debugging",
    taskType: "bug_fix",
    complexity: "moderate",
    description: "Fix reservation bugs across two modules so the inventory follows README.md; hidden tests check every rule.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "Warehouse staff report that orders sometimes oversell stock. README.md documents how the inventory must behave. Fix the code in src/ so that it follows README.md exactly. The visible tests (test/inventory.test.mjs) cover only part of the rules.",
    timeoutMs: 900_000,
    maxTurns: 20,
    evaluator: { type: "agent_tests", tests: ["test/inventory.test.mjs"], hiddenTests: ["test/inventory.hidden.test.mjs"], maxTurns: 20 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": INV_README,
    "workspace/src/reservations.mjs": RES_OK.replace("m.set(sku, (m.get(sku) ?? 0) + qty);", "m.set(sku, qty);").replace(
      "for (const m of this.#byOrder.values()) total += m.get(sku) ?? 0;\n    return total;",
      "for (const m of this.#byOrder.values()) return m.get(sku) ?? 0;\n    return total;",
    ),
    "workspace/src/inventory.mjs": INV_OK.replace('    if (!Number.isInteger(qty) || qty < 1) throw new RangeError("qty must be a positive integer");\n', "").replace(
      '    const m = this.#res.take(orderId);\n    if (!m) throw new Error("unknown order: " + orderId);',
      "    const m = this.#res.get(orderId);\n    if (!m) return;",
    ),
    "workspace/test/inventory.test.mjs": T(`
import { Inventory } from "../src/inventory.mjs";

test("reserve reduces availability", () => {
  const inv = new Inventory({ apple: 10 });
  inv.reserve("o1", "apple", 3);
  assert.equal(inv.available("apple"), 7);
});

test("reservations of different orders add up (no overselling)", () => {
  const inv = new Inventory({ apple: 10 });
  inv.reserve("o1", "apple", 6);
  inv.reserve("o2", "apple", 3);
  assert.equal(inv.available("apple"), 1);
  assert.throws(() => inv.reserve("o3", "apple", 2), { message: "insufficient stock: apple" });
});
`),
    "hidden/test/inventory.hidden.test.mjs": T(`
import { Inventory } from "../src/inventory.mjs";

test("same order, same sku adds up", () => {
  const inv = new Inventory({ pear: 5 });
  inv.reserve("o1", "pear", 2);
  inv.reserve("o1", "pear", 2);
  assert.equal(inv.available("pear"), 1);
  assert.throws(() => inv.reserve("o1", "pear", 2), { message: "insufficient stock: pear" });
  assert.equal(inv.available("pear"), 1);
});
test("release frees every sku of the order", () => {
  const inv = new Inventory({ a: 3, b: 3 });
  inv.reserve("o1", "a", 1);
  inv.reserve("o1", "b", 2);
  inv.reserve("o2", "a", 1);
  assert.equal(inv.release("o1"), true);
  assert.equal(inv.available("a"), 2);
  assert.equal(inv.available("b"), 3);
  assert.equal(inv.release("o1"), false);
  assert.equal(inv.release("nope"), false);
});
test("commit removes stock once and closes the order", () => {
  const inv = new Inventory({ a: 10 });
  inv.reserve("o1", "a", 4);
  inv.commit("o1");
  assert.equal(inv.stock("a"), 6);
  assert.equal(inv.available("a"), 6);
  assert.throws(() => inv.commit("o1"), { message: "unknown order: o1" });
  assert.equal(inv.release("o1"), false);
});
test("qty validation", () => {
  const inv = new Inventory({ a: 10 });
  for (const q of [0, -1, 1.5]) assert.throws(() => inv.reserve("o1", "a", q), RangeError);
  assert.equal(inv.available("a"), 10);
});
test("unknown sku", () => {
  const inv = new Inventory({ a: 1 });
  assert.throws(() => inv.available("zz"), { message: "unknown sku: zz" });
  assert.throws(() => inv.reserve("o1", "zz", 1), { message: "unknown sku: zz" });
});
`),
    "reference/src/reservations.mjs": RES_OK,
    "reference/src/inventory.mjs": INV_OK,
  },
);

// ---- h03: test generation, mutants --------------------------------------------------
const DUR_SRC = R`
const UNITS = { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1 };
const ORDER = ["d", "h", "m", "s", "ms"];

/**
 * Parse a compact duration into milliseconds.
 *
 *   parseDuration("1h30m")   -> 5400000
 *   parseDuration("90s")     -> 90000
 *   parseDuration("2d4h")    -> 187200000
 *   parseDuration("250ms")   -> 250
 *   parseDuration("1m0s")    -> 60000
 *
 * Units: d, h, m, s, ms. Each component is a non-negative integer followed by a unit.
 * Components must appear in descending unit order (d, h, m, s, ms) and each unit at most
 * once; otherwise SyntaxError. No spaces, signs or decimals are allowed (SyntaxError).
 * The empty string is a SyntaxError. A non-string argument is a TypeError.
 */
export function parseDuration(text) {
  if (typeof text !== "string") throw new TypeError("duration must be a string");
  if (text === "") throw new SyntaxError("empty duration");
  const re = /(\d+)(ms|d|h|m|s)/y;
  let pos = 0;
  let last = -1;
  let total = 0;
  while (pos < text.length) {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m) throw new SyntaxError("bad duration: " + text);
    const idx = ORDER.indexOf(m[2]);
    if (idx <= last) throw new SyntaxError("units out of order or repeated: " + text);
    last = idx;
    total += Number(m[1]) * UNITS[m[2]];
    pos = re.lastIndex;
  }
  return total;
}
`;
task(
  {
    id: "h03-tests-duration",
    split: "holdout",
    category: "code_generation",
    taskType: "test_generation",
    complexity: "moderate",
    description: "Write a test suite for parseDuration that passes on the implementation and catches subtle bugs (mutants).",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "src/duration.mjs has no tests. Write a thorough test suite for parseDuration in a new file test/duration.test.mjs using node:test and node:assert/strict. Cover every behaviour described in the function's documentation, so that the suite passes on the current implementation but would fail if any documented behaviour broke. Run your tests before finishing. Do not change src/duration.mjs.",
    timeoutMs: 600_000,
    maxTurns: 14,
    evaluator: { type: "agent_test_generation", testFiles: ["test/duration.test.mjs"], mutants: ["unit-order", "out-of-order", "repeat-allowed", "empty-zero", "day-wrong"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/duration.mjs": DUR_SRC,
    "mutants/unit-order/src/duration.mjs": DUR_SRC.replace("(ms|d|h|m|s)", "(d|h|m|s|ms)"),
    "mutants/out-of-order/src/duration.mjs": DUR_SRC.replace("if (idx <= last)", "if (idx === last)"),
    "mutants/repeat-allowed/src/duration.mjs": DUR_SRC.replace("if (idx <= last)", "if (idx < last)"),
    "mutants/empty-zero/src/duration.mjs": DUR_SRC.replace('if (text === "") throw new SyntaxError("empty duration");', 'if (text === "") return 0;'),
    "mutants/day-wrong/src/duration.mjs": DUR_SRC.replace("d: 86400000", "d: 8640000"),
    "reference-tests/test/duration.test.mjs": T(`
import { parseDuration } from "../src/duration.mjs";

test("examples", () => {
  assert.equal(parseDuration("1h30m"), 5400000);
  assert.equal(parseDuration("90s"), 90000);
  assert.equal(parseDuration("2d4h"), 187200000);
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(parseDuration("1m0s"), 60000);
  assert.equal(parseDuration("1s500ms"), 1500);
});
test("order and repetition", () => {
  assert.throws(() => parseDuration("1s1m"), SyntaxError);
  assert.throws(() => parseDuration("1m2m"), SyntaxError);
});
test("malformed", () => {
  for (const t of ["", "1 h", "-1h", "1.5h", "h", "1x"]) assert.throws(() => parseDuration(t), SyntaxError, t);
  assert.throws(() => parseDuration(5), TypeError);
});
`),
  },
);

// ---- h04: feature implementation (glob matching), hidden edge cases ----------------
const GLOB_README = `
# mini-glob

\`match(pattern, path)\` returns true when the whole \`path\` matches \`pattern\` (case-sensitive). Paths use \`/\`.

- \`?\` matches exactly one character except \`/\`.
- \`*\` matches any run of characters (including none) except \`/\`.
- \`**\` as a whole path segment matches zero or more whole segments: \`a/**/b\` matches \`a/b\`, \`a/x/b\` and
  \`a/x/y/b\`; a leading \`**/\` matches at any depth (\`**/x.js\` matches \`x.js\` and \`a/b/x.js\`); a trailing
  \`/**\` matches everything below (\`src/**\` matches \`src/a\` and \`src/a/b.js\`); \`**\` alone matches any path.
  \`**\` that is not a whole segment (e.g. \`a**b\`) behaves like \`*\`.
- \`[abc]\`, \`[a-z]\` match one character from the set or range; \`[!abc]\` matches one character NOT in the set.
  A bracket expression never matches \`/\`. An unclosed \`[\` throws SyntaxError.
- A backslash escapes the next character so it matches literally (e.g. backslash-star matches \`*\`). A trailing
  backslash throws SyntaxError.
- Every other character matches itself (\`.\`, \`+\`, \`(\` and so on are not special).
`;
task(
  {
    id: "h04-glob-match",
    split: "holdout",
    category: "code_generation",
    taskType: "feature_implementation",
    complexity: "complex",
    description: "Implement glob matching to a written spec; hidden tests check the edge cases.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "Implement match(pattern, path) in src/glob.mjs according to the rules in README.md. The visible tests (test/glob.test.mjs) are not exhaustive: every rule in README.md will be checked.",
    timeoutMs: 900_000,
    maxTurns: 20,
    evaluator: { type: "agent_tests", tests: ["test/glob.test.mjs"], hiddenTests: ["test/glob.hidden.test.mjs"], maxTurns: 20 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": GLOB_README,
    "workspace/src/glob.mjs": `export function match(pattern, path) {\n  throw new Error("not implemented");\n}\n`,
    "workspace/test/glob.test.mjs": T(`
import { match } from "../src/glob.mjs";

test("star within a segment", () => {
  assert.equal(match("*.js", "app.js"), true);
  assert.equal(match("*.js", "src/app.js"), false);
  assert.equal(match("src/*.js", "src/app.js"), true);
});
test("question mark", () => {
  assert.equal(match("?.md", "a.md"), true);
  assert.equal(match("?.md", "ab.md"), false);
});
`),
    "hidden/test/glob.hidden.test.mjs": T(R`
import { match } from "../src/glob.mjs";

const cases = [
  ["*", "", true], ["*", "a/b", false], ["a*b", "ab", true], ["a*b", "axxb", true], ["?", "/", false],
  ["a/**/b", "a/b", true], ["a/**/b", "a/x/b", true], ["a/**/b", "a/x/y/b", true], ["a/**/b", "a/x/y/c", false],
  ["**/x.js", "x.js", true], ["**/x.js", "a/b/x.js", true], ["**/x.js", "a/b/y.js", false],
  ["src/**", "src/a", true], ["src/**", "src/a/b.js", true], ["src/**", "lib/a", false], ["**", "a/b/c", true],
  ["a**b", "axxb", true], ["a**b", "ax/xb", false],
  ["[abc].txt", "b.txt", true], ["[abc].txt", "d.txt", false], ["file[0-9].log", "file7.log", true], ["file[0-9].log", "filex.log", false],
  ["[!abc]x", "dx", true], ["[!abc]x", "ax", false], ["a[!b]c", "a/c", false], ["a[b-d]c", "a/c", false],
  ["\\*.js", "*.js", true], ["\\*.js", "a.js", false], ["a\\?", "a?", true], ["a\\?", "ab", false],
  ["a.b", "a.b", true], ["a.b", "axb", false], ["(x)+", "(x)+", true], ["$^", "$^", true], ["A*", "abc", false],
];
for (const [p, s, want] of cases) test(p + " ~ " + s, () => assert.equal(match(p, s), want));

test("syntax errors", () => {
  assert.throws(() => match("a[bc", "ab"), SyntaxError);
  assert.throws(() => match("abc\\", "abc"), SyntaxError);
});
`),
    "reference/src/glob.mjs": R`
const escapeRe = (c) => c.replace(/[.*+?^$(){}|[\]\\\/]/g, "\\$&");

export function toRegExp(pattern) {
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        const atStart = i === 0 || pattern[i - 1] === "/";
        const atEnd = i + 2 === pattern.length || pattern[i + 2] === "/";
        if (atStart && atEnd) {
          if (i + 2 === pattern.length) {
            re += ".*";
            i += 2;
          } else {
            re += "(?:[^/]*/)*";
            i += 3;
          }
          continue;
        }
        re += "[^/]*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i++;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i++;
      continue;
    }
    if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) throw new SyntaxError("unclosed [ in " + pattern);
      let body = pattern.slice(i + 1, end);
      let neg = false;
      if (body.startsWith("!")) {
        neg = true;
        body = body.slice(1);
      }
      if (body === "") throw new SyntaxError("empty bracket in " + pattern);
      re += "(?!/)[" + (neg ? "^" : "") + body.replace(/[\\\]^]/g, "\\$&") + "]";
      i = end + 1;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= pattern.length) throw new SyntaxError("trailing escape in " + pattern);
      re += escapeRe(pattern[i + 1]);
      i += 2;
      continue;
    }
    re += escapeRe(c);
    i++;
  }
  return new RegExp(re + "$");
}

export function match(pattern, path) {
  return toRegExp(pattern).test(path);
}
`,
  },
);

// ---- h05: refactoring (rename across files with a deprecated alias) ----------------
const NAMES_BODY = `u.nickname || [u.first, u.last].filter(Boolean).join(" ") || "anonymous"`;
task(
  {
    id: "h05-refactor-rename",
    split: "holdout",
    category: "code_generation",
    taskType: "refactoring",
    complexity: "moderate",
    description: "Rename a function across a codebase, keeping a documented deprecated alias.",
    expectedTools: ["search_files", "read_file", "write_file", "run_tests"],
    prompt:
      "Rename the function getUserName to displayName throughout src/: its definition and every place that uses or re-exports it. Keep backwards compatibility with a deprecated alias: src/users/names.mjs must still export getUserName, implemented by calling displayName, and marked with a @deprecated JSDoc comment. Keep displayName an `export function` declaration, and declare the alias inline (`export function getUserName` or `export const getUserName`). No other file in src/ may refer to getUserName after the change. Behaviour must not change; the existing tests must keep passing.",
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/names.test.mjs"], hiddenTests: ["test/names.hidden.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            { path: "src/users/names.mjs", required: ["export\\s+function\\s+displayName\\s*\\(", "@deprecated", "export\\s+(?:function|const)\\s+getUserName\\b"] },
            { path: "src/report.mjs", forbidden: ["getUserName"], required: ["displayName"] },
            { path: "src/email.mjs", forbidden: ["getUserName"], required: ["displayName"] },
            { path: "src/admin/list.mjs", forbidden: ["getUserName"], required: ["displayName"] },
            { path: "src/index.mjs", forbidden: ["getUserName"], required: ["displayName"] },
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/users/names.mjs": `/** Name to show for a user. */\nexport function getUserName(u) {\n  return ${NAMES_BODY};\n}\n`,
    "workspace/src/report.mjs": `import { getUserName } from "./users/names.mjs";\n\nexport const reportLine = (u, n) => getUserName(u) + ": " + n;\n`,
    "workspace/src/email.mjs": `import { getUserName } from "./users/names.mjs";\n\nexport const greeting = (u) => "Hi " + getUserName(u) + ",";\n`,
    "workspace/src/admin/list.mjs": `import { getUserName } from "../users/names.mjs";\n\nexport const listUsers = (users) => users.map(getUserName).sort();\n`,
    "workspace/src/index.mjs": `export { getUserName } from "./users/names.mjs";\nexport { reportLine } from "./report.mjs";\nexport { greeting } from "./email.mjs";\nexport { listUsers } from "./admin/list.mjs";\n`,
    "workspace/test/names.test.mjs": T(`
import { getUserName } from "../src/users/names.mjs";
import { reportLine } from "../src/report.mjs";

test("names", () => {
  assert.equal(getUserName({ first: "Ada", last: "Lovelace" }), "Ada Lovelace");
  assert.equal(getUserName({ nickname: "ada" }), "ada");
  assert.equal(getUserName({}), "anonymous");
});
test("report", () => assert.equal(reportLine({ first: "Ada" }, 3), "Ada: 3"));
`),
    "hidden/test/names.hidden.test.mjs": T(`
import { displayName, getUserName } from "../src/users/names.mjs";
import * as index from "../src/index.mjs";
import { greeting } from "../src/email.mjs";
import { listUsers } from "../src/admin/list.mjs";

test("displayName", () => {
  assert.equal(displayName({ first: "Grace", last: "Hopper" }), "Grace Hopper");
  assert.equal(displayName({ last: "Hopper" }), "Hopper");
  assert.equal(displayName({}), "anonymous");
});
test("alias delegates", () => assert.equal(getUserName({ nickname: "gh" }), displayName({ nickname: "gh" })));
test("index exports displayName", () => {
  assert.equal(typeof index.displayName, "function");
  assert.equal(index.reportLine({ nickname: "z" }, 1), "z: 1");
});
test("callers unchanged", () => {
  assert.equal(greeting({ first: "Al" }), "Hi Al,");
  assert.deepEqual(listUsers([{ first: "b" }, { nickname: "a" }]), ["a", "b"]);
});
`),
    "reference/src/users/names.mjs": `/** Name to show for a user. */\nexport function displayName(u) {\n  return ${NAMES_BODY};\n}\n\n/** @deprecated Use displayName. */\nexport function getUserName(u) {\n  return displayName(u);\n}\n`,
    "reference/src/report.mjs": `import { displayName } from "./users/names.mjs";\n\nexport const reportLine = (u, n) => displayName(u) + ": " + n;\n`,
    "reference/src/email.mjs": `import { displayName } from "./users/names.mjs";\n\nexport const greeting = (u) => "Hi " + displayName(u) + ",";\n`,
    "reference/src/admin/list.mjs": `import { displayName } from "../users/names.mjs";\n\nexport const listUsers = (users) => users.map(displayName).sort();\n`,
    "reference/src/index.mjs": `export { displayName } from "./users/names.mjs";\nexport { reportLine } from "./report.mjs";\nexport { greeting } from "./email.mjs";\nexport { listUsers } from "./admin/list.mjs";\n`,
  },
);

// ---- h06: debugging an LRU cache from a failing test ------------------------------
const LRU_DOC = `
/**
 * Least-recently-used cache.
 *
 * - get(k) returns the value (or undefined) and marks k as most recently used.
 * - peek(k) returns the value without changing recency.
 * - has(k) is true when k is stored, even if its value is undefined.
 * - set(k, v) stores v and marks k as most recently used. Updating an existing key never evicts.
 *   Adding a new key when the cache is full evicts the least recently used key.
 * - delete(k), size, keys() (least to most recently used).
 */`;
const LRU_HEAD = `
export class LRU {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity must be a positive integer");
    this.capacity = capacity;
    this.map = new Map();
  }
`;
const LRU_TAIL = `
  delete(k) {
    return this.map.delete(k);
  }

  get size() {
    return this.map.size;
  }

  keys() {
    return [...this.map.keys()];
  }
}
`;
task(
  {
    id: "h06-debug-lru",
    split: "holdout",
    category: "code_debugging",
    taskType: "debugging",
    complexity: "moderate",
    description: "Diagnose and fix defects in an LRU cache starting from one failing test; hidden tests check the documented contract.",
    expectedTools: ["read_file", "run_tests", "write_file"],
    prompt:
      "Users report that our cache (src/lru.mjs) evicts entries that were just used. A failing test in test/lru.test.mjs reproduces one symptom. Find and fix every defect so the class behaves exactly as its documentation comment describes, without changing the public API.",
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: { type: "agent_tests", tests: ["test/lru.test.mjs"], hiddenTests: ["test/lru.hidden.test.mjs"], maxTurns: 16 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/lru.mjs":
      LRU_DOC.replace(/^\n/, "") +
      LRU_HEAD +
      `
  get(k) {
    return this.map.get(k);
  }

  peek(k) {
    return this.map.get(k);
  }

  has(k) {
    return this.map.get(k) !== undefined;
  }

  set(k, v) {
    if (this.map.size >= this.capacity) this.map.delete(this.map.keys().next().value);
    this.map.set(k, v);
    return this;
  }
` +
      LRU_TAIL,
    "workspace/test/lru.test.mjs": T(`
import { LRU } from "../src/lru.mjs";

test("evicts the least recently set key", () => {
  const c = new LRU(2);
  c.set("a", 1).set("b", 2).set("c", 3);
  assert.deepEqual(c.keys(), ["b", "c"]);
});

test("get refreshes recency", () => {
  const c = new LRU(2);
  c.set("a", 1).set("b", 2);
  c.get("a");
  c.set("c", 3);
  assert.equal(c.get("a"), 1);
  assert.equal(c.has("b"), false);
});
`),
    "hidden/test/lru.hidden.test.mjs": T(`
import { LRU } from "../src/lru.mjs";

test("updating an existing key at capacity does not evict and refreshes it", () => {
  const c = new LRU(2);
  c.set("a", 1).set("b", 2).set("a", 10);
  assert.equal(c.size, 2);
  assert.deepEqual(c.keys(), ["b", "a"]);
  c.set("c", 3);
  assert.deepEqual(c.keys(), ["a", "c"]);
  assert.equal(c.get("a"), 10);
});
test("peek does not refresh", () => {
  const c = new LRU(2);
  c.set("a", 1).set("b", 2);
  assert.equal(c.peek("a"), 1);
  c.set("c", 3);
  assert.equal(c.has("a"), false);
});
test("undefined values are stored", () => {
  const c = new LRU(2);
  c.set("u", undefined);
  assert.equal(c.has("u"), true);
  assert.equal(c.size, 1);
});
test("get on a missing key does not change order", () => {
  const c = new LRU(2);
  c.set("a", 1).set("b", 2);
  assert.equal(c.get("zz"), undefined);
  assert.deepEqual(c.keys(), ["a", "b"]);
});
test("capacity 1 and validation", () => {
  const c = new LRU(1);
  c.set("a", 1).set("b", 2);
  assert.deepEqual(c.keys(), ["b"]);
  assert.throws(() => new LRU(0), RangeError);
});
`),
    "reference/src/lru.mjs":
      LRU_DOC.replace(/^\n/, "") +
      LRU_HEAD +
      `
  get(k) {
    if (!this.map.has(k)) return undefined;
    const v = this.map.get(k);
    this.map.delete(k);
    this.map.set(k, v);
    return v;
  }

  peek(k) {
    return this.map.get(k);
  }

  has(k) {
    return this.map.has(k);
  }

  set(k, v) {
    if (this.map.has(k)) this.map.delete(k);
    else if (this.map.size >= this.capacity) this.map.delete(this.map.keys().next().value);
    this.map.set(k, v);
    return this;
  }
` +
      LRU_TAIL,
  },
);

// ---- h07: dependency analysis (layering) -> JSON answers ---------------------------
const H07 = {
  violations: ["data/prices.mjs -> services/tax.mjs", "services/price.mjs -> ui/view.mjs", "util/format.mjs -> services/tax.mjs"],
  mostImported: "util/format.mjs",
  maxDepth: 7,
};
task(
  {
    id: "h07-layer-violations",
    split: "holdout",
    category: "tool_orchestration",
    taskType: "dependency_analysis",
    complexity: "moderate",
    description: "Check a layered architecture's import rules and measure the import graph.",
    expectedTools: ["list_files", "read_file", "search_files", "write_file"],
    prompt: `This project is meant to follow a layered architecture: files in src/ui/ may import from ui, services and util; files in src/services/ may import from services, data and util; files in src/data/ may import from data and util; files in src/util/ may import only from util. src/main.mjs is the entry point and may import anything.

Analyse the static \`import ... from\` statements (ignore commented-out code) and write \`layers.json\` at the repository root with exactly these keys, using paths relative to src/:

- "violations": every import that breaks the rules, as strings of the form "<importing file> -> <imported file>", sorted alphabetically.
- "mostImported": the file imported by the largest number of distinct other files.
- "maxDepth": the number of import edges on the longest import chain starting at main.mjs.

Do not modify the source files.`,
    timeoutMs: 600_000,
    maxTurns: 18,
    evaluator: { type: "agent_file_json", file: "layers.json", expected: H07, allowExtraKeys: false },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/main.mjs": `import { start } from "./ui/app.mjs";\nimport { env } from "./util/env.mjs";\n\nstart(env("MODE"));\n`,
    "workspace/src/ui/app.mjs": `import { render } from "./view.mjs";\nimport { cartTotal } from "../services/cart.mjs";\nimport { money } from "../util/format.mjs";\n// import { debug } from "../data/db.mjs";\n\nexport const start = (mode) => render(mode + " " + money(cartTotal("c1")));\n`,
    "workspace/src/ui/view.mjs": `import { money } from "../util/format.mjs";\n\nexport const render = (s) => s;\nexport const badge = (c) => "[" + money(c) + "]";\n`,
    "workspace/src/services/cart.mjs": `import { loadCart } from "../data/carts.mjs";\nimport { priceOf } from "./price.mjs";\nimport { money } from "../util/format.mjs";\n\nexport const cartTotal = (id) => loadCart(id).reduce((s, sku) => s + priceOf(sku), 0);\nexport const show = (id) => money(cartTotal(id));\n`,
    "workspace/src/services/price.mjs": `import { listPrice } from "../data/prices.mjs";\nimport { badge } from "../ui/view.mjs";\n\nexport const priceOf = (sku) => listPrice(sku);\nexport const priceBadge = (sku) => badge(listPrice(sku));\n`,
    "workspace/src/services/tax.mjs": `import { env } from "../util/env.mjs";\n\nexport const taxRate = () => Number(env("TAX") ?? 0);\n`,
    "workspace/src/data/carts.mjs": `import { db } from "./db.mjs";\n\nexport const loadCart = (id) => db.carts[id] ?? [];\n`,
    "workspace/src/data/prices.mjs": `import { db } from "./db.mjs";\nimport { money } from "../util/format.mjs";\nimport { taxRate } from "../services/tax.mjs";\n\nexport const listPrice = (sku) => Math.round((db.prices[sku] ?? 0) * (1 + taxRate()));\nexport const label = (sku) => money(listPrice(sku));\n`,
    "workspace/src/data/db.mjs": `import { env } from "../util/env.mjs";\n\nexport const db = { carts: { c1: ["a"] }, prices: { a: 250 }, url: env("DB_URL") };\n`,
    "workspace/src/util/env.mjs": `export const env = (k) => globalThis.process?.env?.[k];\n`,
    "workspace/src/util/format.mjs": `import { taxRate } from "../services/tax.mjs";\n\nexport const money = (c) => "$" + (c / 100).toFixed(2) + (taxRate() ? " incl. tax" : "");\n`,
    "reference/layers.json": H07,
  },
);

// ---- h08: config option + documentation (README table, .env.example) --------------
const CFG_README = `
# config

## Environment variables

| Variable | Default | Description |
|---|---|---|
| \`PORT\` | \`8080\` | HTTP port (1-65535) |
| \`LOG_LEVEL\` | \`info\` | One of debug, info, warn, error |
`;
const CFG_SRC = `
const LEVELS = ["debug", "info", "warn", "error"];

export function loadConfig(env = {}) {
  const port = env.PORT === undefined ? 8080 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer between 1 and 65535");
  const logLevel = env.LOG_LEVEL ?? "info";
  if (!LEVELS.includes(logLevel)) throw new Error("LOG_LEVEL must be one of " + LEVELS.join(", "));
  return { port, logLevel };
}
`;
task(
  {
    id: "h08-config-env-docs",
    split: "holdout",
    category: "code_generation",
    taskType: "documentation_update",
    complexity: "moderate",
    description: "Add an environment variable to a config loader and document it in README and .env.example.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      'Add support for a CACHE_TTL_SECONDS environment variable to loadConfig in src/config.mjs. It defaults to 300 only when the variable is absent (undefined); any other value, including the empty string, must be a positive integer (otherwise throw Error("CACHE_TTL_SECONDS must be a positive integer")), and is returned as cacheTtlSeconds (a number). Then document it: add a row to the environment variable table in README.md in the same format as the existing rows (variable name in backticks, `300` in the Default column), and add it with its default value to .env.example. Keep existing behaviour and tests passing.',
    timeoutMs: 600_000,
    maxTurns: 16,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/config.test.mjs"], hiddenTests: ["test/config.hidden.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            { path: "README.md", required: ["^\\|\\s*`CACHE_TTL_SECONDS`\\s*\\|\\s*`?300`?\\s*\\|", "^\\|\\s*`PORT`"] },
            { path: ".env.example", required: ["^CACHE_TTL_SECONDS=300\\s*$", "^PORT=8080"] },
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": CFG_README,
    "workspace/.env.example": "PORT=8080\nLOG_LEVEL=info\n",
    "workspace/src/config.mjs": CFG_SRC,
    "workspace/test/config.test.mjs": T(`
import { loadConfig } from "../src/config.mjs";

test("defaults", () => {
  const c = loadConfig({});
  assert.equal(c.port, 8080);
  assert.equal(c.logLevel, "info");
});
test("validation", () => {
  assert.throws(() => loadConfig({ PORT: "70000" }), /PORT/);
  assert.throws(() => loadConfig({ LOG_LEVEL: "loud" }), /LOG_LEVEL/);
});
`),
    "hidden/test/config.hidden.test.mjs": T(`
import { loadConfig } from "../src/config.mjs";

test("cacheTtlSeconds default and override", () => {
  assert.deepEqual(loadConfig({}), { port: 8080, logLevel: "info", cacheTtlSeconds: 300 });
  assert.equal(loadConfig({ CACHE_TTL_SECONDS: "60" }).cacheTtlSeconds, 60);
});
test("cacheTtlSeconds validation", () => {
  for (const v of ["0", "-5", "1.5", "abc", ""]) {
    assert.throws(() => loadConfig({ CACHE_TTL_SECONDS: v }), { message: "CACHE_TTL_SECONDS must be a positive integer" }, v);
  }
});
`),
    "reference/src/config.mjs": CFG_SRC.replace(
      "  return { port, logLevel };",
      '  const cacheTtlSeconds = env.CACHE_TTL_SECONDS === undefined ? 300 : Number(env.CACHE_TTL_SECONDS);\n  if (env.CACHE_TTL_SECONDS === "" || !Number.isInteger(cacheTtlSeconds) || cacheTtlSeconds < 1) throw new Error("CACHE_TTL_SECONDS must be a positive integer");\n  return { port, logLevel, cacheTtlSeconds };',
    ),
    "reference/README.md": CFG_README + "| `CACHE_TTL_SECONDS` | `300` | Cache lifetime in seconds |\n",
    "reference/.env.example": "PORT=8080\nLOG_LEVEL=info\nCACHE_TTL_SECONDS=300\n",
  },
);

// ---- h09: multi-file change (new field through model, serializer, sorting) --------
const TODO_MODEL = `
let seq = 0;

export function createTask({ title, done = false }) {
  if (typeof title !== "string" || title.trim() === "") throw new Error("title is required");
  return { id: ++seq, title: title.trim(), done };
}
`;
task(
  {
    id: "h09-todo-priority",
    split: "holdout",
    category: "code_generation",
    taskType: "multi_file_change",
    complexity: "complex",
    description: "Add a priority field across model, serialization and sorting modules; hidden tests check the whole flow.",
    expectedTools: ["list_files", "read_file", "write_file", "run_tests"],
    prompt: `Add task priorities to this todo library. Requirements:

1. createTask accepts an optional priority: "low", "normal" or "high" (default "normal"); the returned task has a priority field. Any other value throws Error("invalid priority: <value>").
2. toLine writes the priority in parentheses after the checkbox when it is not "normal", e.g. "[ ] (high) Pay rent" or "[x] (low) Water plants"; normal tasks are written exactly as before.
3. fromLine parses that format back into { done, title, priority }; lines without "(high) " or "(low) " have priority "normal" (a title such as "(draft) notes" stays part of the title).
4. sortTasks orders high before normal before low, and keeps creation order (id) within the same priority.
5. dump/load in src/store.mjs must round-trip priorities.

Keep the existing tests passing.`,
    timeoutMs: 900_000,
    maxTurns: 20,
    evaluator: { type: "agent_tests", tests: ["test/todo.test.mjs"], hiddenTests: ["test/todo.hidden.test.mjs"], maxTurns: 20 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/model.mjs": TODO_MODEL,
    "workspace/src/serialize.mjs": R`
export function toLine(t) {
  return (t.done ? "[x] " : "[ ] ") + t.title;
}

export function fromLine(line) {
  const m = /^\[( |x)\] (.+)$/.exec(line);
  if (!m) throw new SyntaxError("bad line: " + line);
  return { done: m[1] === "x", title: m[2] };
}
`,
    "workspace/src/sort.mjs": `export const sortTasks = (tasks) => [...tasks].sort((a, b) => a.id - b.id);\n`,
    "workspace/src/store.mjs": `
import { createTask } from "./model.mjs";
import { fromLine, toLine } from "./serialize.mjs";

export function load(text) {
  return text.split("\\n").filter(Boolean).map((l) => createTask(fromLine(l)));
}

export function dump(tasks) {
  return tasks.map(toLine).join("\\n") + "\\n";
}
`,
    "workspace/test/todo.test.mjs": T(`
import { createTask } from "../src/model.mjs";
import { fromLine, toLine } from "../src/serialize.mjs";
import { sortTasks } from "../src/sort.mjs";
import { dump, load } from "../src/store.mjs";

test("create and serialize", () => {
  const t = createTask({ title: "  Buy milk " });
  assert.equal(t.title, "Buy milk");
  assert.equal(toLine(t), "[ ] Buy milk");
  assert.equal(toLine({ ...t, done: true }), "[x] Buy milk");
});
test("parse", () => {
  const p = fromLine("[x] Walk dog");
  assert.equal(p.done, true);
  assert.equal(p.title, "Walk dog");
  assert.throws(() => fromLine("Walk dog"), SyntaxError);
});
test("sort by creation", () => {
  const a = createTask({ title: "a" });
  const b = createTask({ title: "b" });
  assert.deepEqual(sortTasks([b, a]).map((t) => t.title), ["a", "b"]);
});
test("round trip", () => assert.equal(dump(load("[ ] a\\n[x] b\\n")), "[ ] a\\n[x] b\\n"));
`),
    "hidden/test/todo.hidden.test.mjs": T(`
import { createTask } from "../src/model.mjs";
import { fromLine, toLine } from "../src/serialize.mjs";
import { sortTasks } from "../src/sort.mjs";
import { dump, load } from "../src/store.mjs";

test("priority default and validation", () => {
  assert.equal(createTask({ title: "x" }).priority, "normal");
  assert.equal(createTask({ title: "x", priority: "high" }).priority, "high");
  assert.throws(() => createTask({ title: "x", priority: "urgent" }), { message: "invalid priority: urgent" });
});
test("toLine", () => {
  assert.equal(toLine(createTask({ title: "Pay rent", priority: "high" })), "[ ] (high) Pay rent");
  assert.equal(toLine({ ...createTask({ title: "Water plants", priority: "low" }), done: true }), "[x] (low) Water plants");
  assert.equal(toLine(createTask({ title: "Read" })), "[ ] Read");
});
test("fromLine", () => {
  assert.deepEqual(fromLine("[ ] (high) Pay rent"), { done: false, title: "Pay rent", priority: "high" });
  assert.deepEqual(fromLine("[x] (low) Water"), { done: true, title: "Water", priority: "low" });
  assert.deepEqual(fromLine("[ ] (draft) notes"), { done: false, title: "(draft) notes", priority: "normal" });
  assert.deepEqual(fromLine("[ ] Read"), { done: false, title: "Read", priority: "normal" });
});
test("sort by priority then creation", () => {
  const a = createTask({ title: "a", priority: "low" });
  const b = createTask({ title: "b" });
  const c = createTask({ title: "c", priority: "high" });
  const d = createTask({ title: "d" });
  const e = createTask({ title: "e", priority: "high" });
  assert.deepEqual(sortTasks([a, b, c, d, e]).map((t) => t.title), ["c", "e", "b", "d", "a"]);
});
test("store round trip keeps priorities", () => {
  const text = "[ ] (high) a\\n[x] b\\n[ ] (low) c\\n";
  assert.equal(dump(load(text)), text);
  assert.deepEqual(load(text).map((t) => t.priority), ["high", "normal", "low"]);
});
`),
    "reference/src/model.mjs": `
let seq = 0;
const PRIORITIES = ["low", "normal", "high"];

export function createTask({ title, done = false, priority = "normal" }) {
  if (typeof title !== "string" || title.trim() === "") throw new Error("title is required");
  if (!PRIORITIES.includes(priority)) throw new Error("invalid priority: " + priority);
  return { id: ++seq, title: title.trim(), done, priority };
}
`,
    "reference/src/serialize.mjs": R`
export function toLine(t) {
  const pr = t.priority && t.priority !== "normal" ? "(" + t.priority + ") " : "";
  return (t.done ? "[x] " : "[ ] ") + pr + t.title;
}

export function fromLine(line) {
  const m = /^\[( |x)\] (?:\((high|low)\) )?(.+)$/.exec(line);
  if (!m) throw new SyntaxError("bad line: " + line);
  return { done: m[1] === "x", title: m[3], priority: m[2] ?? "normal" };
}
`,
    "reference/src/sort.mjs": `const RANK = { high: 0, normal: 1, low: 2 };\n\nexport const sortTasks = (tasks) => [...tasks].sort((a, b) => RANK[a.priority ?? "normal"] - RANK[b.priority ?? "normal"] || a.id - b.id);\n`,
  },
);

// ---- h10: repeated tool calls (edit 10 locale files) ------------------------------
const LOCALES = {
  en: { "cart.empty": "Your cart is empty", "cart.title": "Cart", "checkout.pay": "Pay now", "nav.home": "Home", confirm: "Confirm order" },
  de: { "cart.empty": "Ihr Warenkorb ist leer", "cart.title": "Warenkorb", "checkout.pay": "Jetzt bezahlen", "nav.home": "Startseite", confirm: "Bestellung bestätigen" },
  fr: { "cart.empty": "Votre panier est vide", "cart.title": "Panier", "checkout.pay": "Payer maintenant", "nav.home": "Accueil", confirm: "Confirmer la commande" },
  es: { "cart.empty": "Tu carrito está vacío", "cart.title": "Carrito", "checkout.pay": "Pagar ahora", "nav.home": "Inicio", confirm: "Confirmar pedido" },
  it: { "cart.empty": "Il carrello è vuoto", "cart.title": "Carrello", "checkout.pay": "Paga ora", "nav.home": "Home", confirm: "Conferma ordine" },
  pt: { "cart.empty": "Seu carrinho está vazio", "cart.title": "Carrinho", "checkout.pay": "Pagar agora", "nav.home": "Início", confirm: "Confirmar encomenda" },
  nl: { "cart.empty": "Je winkelwagen is leeg", "cart.title": "Winkelwagen", "checkout.pay": "Nu betalen", "nav.home": "Home", confirm: "Bestelling bevestigen" },
  sv: { "cart.empty": "Din varukorg är tom", "cart.title": "Varukorg", "checkout.pay": "Betala nu", "nav.home": "Hem", confirm: "Bekräfta beställning" },
  pl: { "cart.empty": "Twój koszyk jest pusty", "cart.title": "Koszyk", "checkout.pay": "Zapłać teraz", "nav.home": "Strona główna", confirm: "Potwierdź zamówienie" },
  tr: { "cart.empty": "Sepetiniz boş", "cart.title": "Sepet", "checkout.pay": "Şimdi öde", "nav.home": "Ana sayfa", confirm: "Siparişi onayla" },
};
const localeBefore = (l) => Object.fromEntries(Object.entries(LOCALES[l]).filter(([k]) => k !== "confirm"));
const localeAfter = (l) => {
  const v = LOCALES[l];
  return { "cart.isEmpty": v["cart.empty"], "cart.title": v["cart.title"], "checkout.confirm": v.confirm, "checkout.pay": v["checkout.pay"], "nav.home": v["nav.home"] };
};
const H10_FILES = {};
for (const l of Object.keys(LOCALES)) {
  H10_FILES[`workspace/locales/${l}.json`] = localeBefore(l);
  H10_FILES[`reference/locales/${l}.json`] = localeAfter(l);
}
task(
  {
    id: "h10-locale-keys",
    split: "holdout",
    category: "tool_orchestration",
    taskType: "repeated_tool_calls",
    complexity: "simple",
    description: "Rename a key and add a translated key in ten locale files.",
    expectedTools: ["list_files", "read_file", "write_file", "run_tests"],
    prompt: `Update every locale file in locales/ (ten JSON files):

1. Rename the key "cart.empty" to "cart.isEmpty", keeping its value.
2. Add the key "checkout.confirm" with this translation for each locale:

| Locale | checkout.confirm |
|---|---|
${Object.entries(LOCALES)
  .map(([l, v]) => `| ${l} | ${v.confirm} |`)
  .join("\n")}

Leave all other keys and values unchanged. Keep the files valid JSON (UTF-8). Run the tests when done.`,
    timeoutMs: 900_000,
    maxTurns: 30,
    evaluator: { type: "agent_tests", tests: ["test/locales.test.mjs"], hiddenTests: ["test/locales.hidden.test.mjs"], maxTurns: 30 },
  },
  {
    "workspace/package.json": PKG,
    ...H10_FILES,
    "workspace/test/locales.test.mjs": T(`
import { readdirSync, readFileSync } from "node:fs";

const dir = new URL("../locales/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();

test("ten locale files with identical key sets", () => {
  assert.equal(files.length, 10);
  const keys = files.map((f) => Object.keys(JSON.parse(readFileSync(new URL(f, dir), "utf8"))).sort().join(","));
  assert.equal(new Set(keys).size, 1, "all locales must define the same keys");
});
`),
    "hidden/test/locales.hidden.test.mjs": T(`
import { readFileSync } from "node:fs";

const expected = ${JSON.stringify(Object.fromEntries(Object.keys(LOCALES).map((l) => [l, localeAfter(l)])), null, 2)};

for (const [locale, want] of Object.entries(expected)) {
  test(locale, () => {
    const got = JSON.parse(readFileSync(new URL("../locales/" + locale + ".json", import.meta.url), "utf8"));
    assert.deepEqual(got, want);
  });
}
`),
  },
);

// ---- h11: business-day calendar bug fix (complex) ----------------------------------
const CAL_README = `
# business-days

All dates are "YYYY-MM-DD" strings and all date arithmetic is in UTC.

- \`isBusinessDay(date, holidays = [])\`: false on Saturdays, Sundays and dates listed in \`holidays\`.
- \`addBusinessDays(date, n, holidays = [])\`:
  - n > 0: move forward one calendar day at a time, counting only business days, until n have been counted.
  - n < 0: the same, backwards.
  - n = 0: return \`date\` itself if it is a business day, otherwise the next business day after it.
  - n must be an integer (otherwise RangeError). An invalid date string (not exactly YYYY-MM-DD) throws TypeError.
- Returned dates are always zero-padded "YYYY-MM-DD".
`;
const DATES_OK = R`
export function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new TypeError("invalid date: " + s);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

export function formatDate(d) {
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0");
}

export function addDays(d, n) {
  return new Date(d.getTime() + n * 86400000);
}

export function isWeekend(d) {
  const w = d.getUTCDay();
  return w === 0 || w === 6;
}
`;
const CAL_OK = `
import { addDays, formatDate, isWeekend, parseDate } from "./dates.mjs";

export function isBusinessDay(date, holidays = []) {
  return !isWeekend(parseDate(date)) && !holidays.includes(date);
}

export function addBusinessDays(date, n, holidays = []) {
  if (!Number.isInteger(n)) throw new RangeError("n must be an integer");
  let d = parseDate(date);
  const ok = (x) => !isWeekend(x) && !holidays.includes(formatDate(x));
  if (n === 0) {
    while (!ok(d)) d = addDays(d, 1);
    return formatDate(d);
  }
  const step = n > 0 ? 1 : -1;
  let left = Math.abs(n);
  while (left > 0) {
    d = addDays(d, step);
    if (ok(d)) left--;
  }
  return formatDate(d);
}
`;
task(
  {
    id: "h11-business-days",
    split: "holdout",
    category: "code_debugging",
    taskType: "bug_fix",
    complexity: "complex",
    description: "Fix several date-arithmetic bugs across two modules so business-day calculations follow README.md.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "The business-day calculator gives wrong due dates around holidays, and other reports suggest more problems. README.md specifies the behaviour. Fix src/ so that it follows README.md exactly. The visible tests (test/calendar.test.mjs) do not cover every rule.",
    timeoutMs: 900_000,
    maxTurns: 20,
    evaluator: { type: "agent_tests", tests: ["test/calendar.test.mjs"], hiddenTests: ["test/calendar.hidden.test.mjs"], maxTurns: 20 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": CAL_README,
    "workspace/src/dates.mjs": DATES_OK.replace(
      'return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0");',
      'return d.getUTCFullYear() + "-" + (d.getUTCMonth() + 1) + "-" + d.getUTCDate();',
    ),
    "workspace/src/calendar.mjs": CAL_OK.replace("!holidays.includes(formatDate(x))", "!holidays.includes(x)")
      .replace("    while (!ok(d)) d = addDays(d, 1);\n", "")
      .replace("const step = n > 0 ? 1 : -1;", "const step = 1;"),
    "workspace/test/calendar.test.mjs": T(`
import { addBusinessDays } from "../src/calendar.mjs";

test("skips weekends", () => assert.equal(addBusinessDays("2026-11-13", 1), "2026-11-16"));
test("skips holidays", () => assert.equal(addBusinessDays("2026-12-24", 1, ["2026-12-25"]), "2026-12-28"));
`),
    "hidden/test/calendar.hidden.test.mjs": T(`
import { addBusinessDays, isBusinessDay } from "../src/calendar.mjs";

test("zero-padded output", () => assert.equal(addBusinessDays("2026-03-05", 1), "2026-03-06"));
test("several days across a weekend", () => {
  assert.equal(addBusinessDays("2026-03-06", 1), "2026-03-09");
  assert.equal(addBusinessDays("2026-03-05", 3), "2026-03-10");
});
test("month and year boundaries", () => {
  assert.equal(addBusinessDays("2026-05-29", 1), "2026-06-01");
  assert.equal(addBusinessDays("2026-02-27", 1), "2026-03-02");
});
test("negative n goes backwards", () => {
  assert.equal(addBusinessDays("2026-03-09", -1), "2026-03-06");
  assert.equal(addBusinessDays("2026-01-02", -1, ["2026-01-01"]), "2025-12-31");
});
test("n = 0", () => {
  assert.equal(addBusinessDays("2026-03-05", 0), "2026-03-05");
  assert.equal(addBusinessDays("2026-03-07", 0), "2026-03-09");
  assert.equal(addBusinessDays("2026-12-25", 0, ["2026-12-25"]), "2026-12-28");
});
test("isBusinessDay", () => {
  assert.equal(isBusinessDay("2026-12-24"), true);
  assert.equal(isBusinessDay("2026-12-25", ["2026-12-25"]), false);
  assert.equal(isBusinessDay("2026-12-26"), false);
});
test("validation", () => {
  assert.throws(() => addBusinessDays("2026-03-05", 1.5), RangeError);
  assert.throws(() => addBusinessDays("2026-3-5", 1), TypeError);
});
`),
    "reference/src/dates.mjs": DATES_OK,
    "reference/src/calendar.mjs": CAL_OK,
  },
);

// ---- h12: feature implementation (expression evaluator), complex ------------------
const EXPR_README = `
# calc

\`evaluate(expression, vars = {})\` returns the numeric value of an arithmetic expression.

- Numbers: integers and decimals (\`3\`, \`0.25\`). Whitespace is ignored.
- Operators, from lowest to highest precedence:
  1. \`+\` \`-\` (binary, left-associative)
  2. \`*\` \`/\` \`%\` (left-associative)
  3. unary \`-\` and \`+\`
  4. \`^\` exponent, right-associative, binding tighter than unary minus: \`-2^2\` is -4, \`2^3^2\` is 512, \`2^-1\` is 0.5
- Parentheses group.
- Identifiers (letters, digits and underscores, not starting with a digit) are looked up in \`vars\`; an unknown one
  throws \`ReferenceError("unknown variable: <name>")\`.
- Functions: \`min(a, b, ...)\` and \`max(a, b, ...)\` take one or more arguments, \`abs(x)\` exactly one. An unknown
  function throws \`ReferenceError("unknown function: <name>")\`.
- Division or remainder by zero throws \`RangeError("division by zero")\`.
- Anything malformed (empty input, unbalanced parentheses, a dangling operator, two numbers in a row, an
  unexpected character, a wrong argument count) throws SyntaxError.
`;
task(
  {
    id: "h12-expression-evaluator",
    split: "holdout",
    category: "code_generation",
    taskType: "feature_implementation",
    complexity: "complex",
    description: "Implement an arithmetic expression evaluator to a written grammar; hidden tests check precedence and errors.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt:
      "Implement evaluate(expression, vars) in src/calc.mjs according to README.md. Do not use eval, Function or any library. The visible tests (test/calc.test.mjs) are not exhaustive: every rule in README.md will be checked.",
    timeoutMs: 900_000,
    maxTurns: 20,
    evaluator: { type: "agent_tests", tests: ["test/calc.test.mjs"], hiddenTests: ["test/calc.hidden.test.mjs"], maxTurns: 20 },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": EXPR_README,
    "workspace/src/calc.mjs": `export function evaluate(expression, vars = {}) {\n  throw new Error("not implemented");\n}\n`,
    "workspace/test/calc.test.mjs": T(`
import { evaluate } from "../src/calc.mjs";

test("precedence and grouping", () => {
  assert.equal(evaluate("1 + 2 * 3"), 7);
  assert.equal(evaluate("(1 + 2) * 3"), 9);
  assert.equal(evaluate("10 / 4"), 2.5);
});
test("variables", () => assert.equal(evaluate("x + 1", { x: 41 }), 42));
`),
    "hidden/test/calc.hidden.test.mjs": T(`
import { evaluate } from "../src/calc.mjs";

const values = [
  ["7 % 4", 3], ["8 - 3 - 2", 3], ["16 / 4 / 2", 2], ["-2^2", -4], ["2^3^2", 512], ["2^-1", 0.5], ["--3", 3], ["+4", 4],
  ["2 * -3", -6], ["(2)^(1+1)", 4], ["max(1, 5, 3) + min(4, 2)", 7], ["abs(-3 - 4)", 7], ["max(2)", 2], [" 4 ", 4],
  ["0.5 * 4", 2], ["((1))", 1], ["1 - -1", 2],
];
for (const [e, want] of values) test(e, () => assert.equal(evaluate(e), want));
test("variables in expressions", () => assert.equal(evaluate("x * (y + 1)", { x: 2, y: 3 }), 8));
test("division by zero", () => {
  assert.throws(() => evaluate("1 / 0"), { name: "RangeError", message: "division by zero" });
  assert.throws(() => evaluate("5 % (2 - 2)"), RangeError);
});
test("unknown names", () => {
  assert.throws(() => evaluate("foo + 1"), { name: "ReferenceError", message: "unknown variable: foo" });
  assert.throws(() => evaluate("nope(1)"), { name: "ReferenceError", message: "unknown function: nope" });
});
test("syntax errors", () => {
  for (const e of ["", "1 +", "(1", "1)", "1 2", "2 $ 3", "abs(1, 2)", "max()", "* 3"]) assert.throws(() => evaluate(e), SyntaxError, e);
});
`),
    "reference/src/calc.mjs": R`
const FUNCS = {
  min: (a) => Math.min(...a),
  max: (a) => Math.max(...a),
  abs: (a) => {
    if (a.length !== 1) throw new SyntaxError("abs takes exactly one argument");
    return Math.abs(a[0]);
  },
};

function tokenize(s) {
  const out = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)|([A-Za-z_]\w*)|([-+*/%^(),]))/y;
  let pos = 0;
  while (pos < s.length) {
    if (/^\s*$/.test(s.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(s);
    if (!m) throw new SyntaxError("unexpected character at " + pos);
    pos = re.lastIndex;
    if (m[1] !== undefined) out.push({ type: "num", n: Number(m[1]), v: m[1] });
    else if (m[2] !== undefined) out.push({ type: "id", v: m[2] });
    else out.push({ type: "op", v: m[3] });
  }
  if (out.length === 0) throw new SyntaxError("empty expression");
  return out;
}

export function evaluate(expression, vars = {}) {
  const toks = tokenize(expression);
  let i = 0;
  const peek = () => toks[i];
  const isOp = (v) => peek() !== undefined && peek().type === "op" && peek().v === v;
  const expect = (v) => {
    if (!isOp(v)) throw new SyntaxError("expected " + v);
    i++;
  };
  function expr() {
    let left = term();
    while (isOp("+") || isOp("-")) {
      const op = toks[i++].v;
      const right = term();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  function term() {
    let left = unary();
    while (isOp("*") || isOp("/") || isOp("%")) {
      const op = toks[i++].v;
      const right = unary();
      if (op !== "*" && right === 0) throw new RangeError("division by zero");
      left = op === "*" ? left * right : op === "/" ? left / right : left % right;
    }
    return left;
  }
  function unary() {
    if (isOp("-") || isOp("+")) {
      const op = toks[i++].v;
      const v = unary();
      return op === "-" ? -v : v;
    }
    return power();
  }
  function power() {
    const base = atom();
    if (isOp("^")) {
      i++;
      return base ** unary();
    }
    return base;
  }
  function atom() {
    const t = toks[i++];
    if (t === undefined) throw new SyntaxError("unexpected end of expression");
    if (t.type === "num") return t.n;
    if (t.type === "id") {
      if (isOp("(")) {
        i++;
        if (isOp(")")) throw new SyntaxError(t.v + "() needs arguments");
        const args = [expr()];
        while (isOp(",")) {
          i++;
          args.push(expr());
        }
        expect(")");
        const f = FUNCS[t.v];
        if (!f) throw new ReferenceError("unknown function: " + t.v);
        return f(args);
      }
      if (!Object.hasOwn(vars, t.v)) throw new ReferenceError("unknown variable: " + t.v);
      return vars[t.v];
    }
    if (t.v === "(") {
      const v = expr();
      expect(")");
      return v;
    }
    throw new SyntaxError("unexpected " + t.v);
  }
  const value = expr();
  if (i < toks.length) throw new SyntaxError("unexpected " + toks[i].v);
  return value;
}
`,
  },
);

writeFileSync(
  join(ROOT, "manifest.json"),
  JSON.stringify(
    {
      version: "v2",
      description:
        "Routy Phase 3 agent benchmark: multi-turn agent tasks on repository fixtures (hidden tests, test generation with mutants, JSON answer files, docs patterns). Stratified dev / holdout split. Do not tune on holdout.",
      tasks: ids,
    },
    null,
    2,
  ) + "\n",
);
console.log(`wrote ${ids.length} tasks`);
