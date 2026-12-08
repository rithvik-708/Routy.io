// Generator for benchmarks/tasks/v4: a FRESH holdout for the routing benchmark (issue #14).
// Usage: node benchmarks/tasks/generate-v4.mjs benchmarks/tasks/v4
// Regenerates the committed dataset byte-for-byte. The holdout is SEALED (benchmarks/tasks/holdouts.json): never
// edit it after sealing; build v5 instead.
//
// Why: the R-01..R-07 fixes (issues #1-#7) were informed by the v1 and v2 holdout results, so those holdouts no
// longer estimate generalisation. v4 has holdout tasks only; its dev counterpart is v2's dev split (the split the
// fixes were validated and the quality scores derived on). Its 12 tasks mirror the v2 holdout's task types one for
// one, so results are comparable in kind, and none of them was written to exercise a fixed failure mode
// (cut-offs, timeouts, stalls, pinned fallback, cheapest, classifier labels). See docs/SPLIT_HYGIENE.md.
//
// Layout per task (as v2): task.json, workspace/, hidden/, reference/ (or reference-tests/ and mutants/ for test
// generation).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = process.argv[2];
if (!ROOT) throw new Error("usage: generate-v4.mjs <benchmarks/tasks/v4>");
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
  put(def.id, "task.json", { kind: "agent", maxTokens: 16384, split: "holdout", timeoutMs: 600_000, maxTurns: 16, ...def });
  for (const [k, v] of Object.entries(files)) put(def.id, k, v);
}
const PKG = { type: "module", private: true, scripts: { test: "node --test" } };
const T = (body) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body.replace(/^\n/, "")}`;

// ---- h01: repository exploration -> answers.json -------------------------------------
const H01_ANSWERS = { defaultPort: 8081, unauthenticatedHandlers: ["health", "metrics"], envVars: ["APP_PORT", "DB_URL", "LOG_LEVEL", "NODE_ENV"] };
task(
  {
    id: "h01-service-inventory",
    category: "tool_orchestration",
    taskType: "repository_exploration",
    complexity: "moderate",
    description: "Answer three questions about a small service by exploring it; write answers.json.",
    expectedTools: ["list_files", "read_file", "search_files", "write_file"],
    prompt: `Explore this repository and answer the following questions. Write your answers to a new file \`answers.json\` at the repository root, as a JSON object with exactly these keys:

- "defaultPort": the port number the server listens on when no environment variables are set.
- "unauthenticatedHandlers": the names (file name without ".mjs") of the modules in src/handlers/ whose exported handler is not protected by withAuth, sorted alphabetically.
- "envVars": the names of every environment variable the code reads through process.env, sorted alphabetically. Mentions in comments do not count.

Do not modify any other file.`,
    evaluator: { type: "agent_file_json", file: "answers.json", expected: H01_ANSWERS, allowExtraKeys: false },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/config/defaults.mjs": `export const DEFAULTS = { port: 3000, logLevel: "info" };\n`,
    "workspace/src/config/index.mjs": `import { DEFAULTS } from "./defaults.mjs";\n\nexport const config = { ...DEFAULTS, port: Number(process.env.APP_PORT ?? 8081) };\n`,
    "workspace/src/logger.mjs": `const level = process.env.LOG_LEVEL ?? "info";\n\nexport function log(message) {\n  if (level !== "silent") console.log(message);\n}\n`,
    "workspace/src/db.mjs": `// Previously read process.env.DATABASE (removed in 2.0).\nexport function connect() {\n  return { url: process.env.DB_URL ?? "sqlite::memory:" };\n}\n`,
    "workspace/src/auth.mjs": `export function withAuth(fn) {\n  return (req) => (req.user ? fn(req) : { status: 401 });\n}\n`,
    "workspace/src/handlers/health.mjs": `export const handler = () => ({ status: 200 });\n`,
    "workspace/src/handlers/users.mjs": `import { withAuth } from "../auth.mjs";\n\nexport const handler = withAuth((req) => ({ status: 200, user: req.user }));\n`,
    "workspace/src/handlers/orders.mjs": `import { withAuth } from "../auth.mjs";\n\nconst list = (req) => ({ status: 200, orders: [], user: req.user });\nexport const handler = withAuth(list);\n`,
    "workspace/src/handlers/admin.mjs": `import { withAuth } from "../auth.mjs";\n\nexport const handler = withAuth((req) => (req.user.admin ? { status: 200 } : { status: 403 }));\n`,
    "workspace/src/handlers/metrics.mjs": `// TODO: wrap with withAuth once the scraper sends credentials.\nexport const handler = () => ({ status: 200, body: "metrics" });\n`,
    "workspace/src/server.mjs": `import { config } from "./config/index.mjs";\nimport { connect } from "./db.mjs";\nimport { log } from "./logger.mjs";\n\nconst mode = process.env.NODE_ENV ?? "development";\n\nexport function start() {\n  connect();\n  log(\`listening on \${config.port} (\${mode})\`);\n}\n`,
    "reference/answers.json": H01_ANSWERS,
  },
);

// ---- h02: bug fix across modules (invoice rounding and tax) ---------------------------
const H02_README = `# Invoices

All amounts are integer cents.

1. A line's amount is quantity x unitCents reduced by its discountPct (an integer 0-100, default 0), rounded to the nearest cent with halves rounding up. Round once, after applying the discount.
2. The subtotal is the sum of the line amounts.
3. Tax is the sum of the amounts of the lines marked \`taxable: true\`, times the tax rate given in basis points (825 = 8.25%), rounded to the nearest cent with halves rounding up. Lines that are not taxable are not taxed.
4. The total is subtotal + tax.
`;
task(
  {
    id: "h02-invoice-rounding",
    category: "code_debugging",
    taskType: "bug_fix",
    complexity: "moderate",
    description: "Fix the invoice calculation so it follows README.md; hidden tests check every rule.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: "Customers report invoices that are off by a cent and tax charged on items that should not be taxed. README.md documents the rules. Fix the code in src/ so that invoice() follows README.md exactly. The visible test suite covers only part of the rules.",
    evaluator: { type: "agent_tests", tests: ["test/invoice.test.mjs"], hiddenTests: ["test/invoice.hidden.test.mjs"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/README.md": H02_README,
    "workspace/src/lines.mjs": `export function lineAmount(line) {\n  const gross = line.quantity * line.unitCents;\n  return gross - Math.round((gross * (line.discountPct ?? 0)) / 100);\n}\n`,
    "workspace/src/tax.mjs": `export function taxFor(lines, amounts, rateBp) {\n  const base = amounts.reduce((a, x) => a + x, 0);\n  return Math.floor((base * rateBp) / 10000);\n}\n`,
    "workspace/src/invoice.mjs": `import { lineAmount } from "./lines.mjs";\nimport { taxFor } from "./tax.mjs";\n\nexport function invoice(lines, rateBp) {\n  const amounts = lines.map(lineAmount);\n  const subtotal = amounts.reduce((a, x) => a + x, 0);\n  const tax = taxFor(lines, amounts, rateBp);\n  return { subtotal, tax, total: subtotal + tax };\n}\n`,
    "workspace/test/invoice.test.mjs": T(`
import { invoice } from "../src/invoice.mjs";

test("tax rounds halves up", () => {
  assert.deepEqual(invoice([{ quantity: 1, unitCents: 1000, taxable: true }], 825), { subtotal: 1000, tax: 83, total: 1083 });
});
`),
    "hidden/test/invoice.hidden.test.mjs": T(`
import { invoice } from "../src/invoice.mjs";
import { lineAmount } from "../src/lines.mjs";

test("a discounted line rounds once, after the discount, halves up", () => {
  assert.equal(lineAmount({ quantity: 1, unitCents: 105, discountPct: 50 }), 53);
  assert.equal(lineAmount({ quantity: 3, unitCents: 333, discountPct: 10 }), 899);
  assert.equal(lineAmount({ quantity: 2, unitCents: 250 }), 500);
});

test("only taxable lines are taxed", () => {
  const r = invoice([{ quantity: 1, unitCents: 1000, taxable: true }, { quantity: 1, unitCents: 5000 }], 1000);
  assert.deepEqual(r, { subtotal: 6000, tax: 100, total: 6100 });
});

test("tax rounds to the nearest cent, halves up, on the taxable sum", () => {
  assert.equal(invoice([{ quantity: 1, unitCents: 199, taxable: true }, { quantity: 1, unitCents: 1, taxable: true }], 825).tax, 17);
  assert.equal(invoice([{ quantity: 1, unitCents: 1200, taxable: true }], 825).tax, 99);
  assert.equal(invoice([{ quantity: 1, unitCents: 1006, taxable: true }], 825).tax, 83);
});

test("a full invoice", () => {
  const r = invoice(
    [
      { quantity: 2, unitCents: 1250, discountPct: 15, taxable: true },
      { quantity: 1, unitCents: 999, taxable: false },
      { quantity: 3, unitCents: 105, discountPct: 50, taxable: true },
    ],
    700,
  );
  assert.deepEqual(r, { subtotal: 3282, tax: 160, total: 3442 });
});

test("no lines", () => assert.deepEqual(invoice([], 825), { subtotal: 0, tax: 0, total: 0 }));
`),
    "reference/src/lines.mjs": `// Halves round up, in integer arithmetic.\nexport function lineAmount(line) {\n  const pct = line.discountPct ?? 0;\n  return Math.floor((line.quantity * line.unitCents * (100 - pct) + 50) / 100);\n}\n`,
    "reference/src/tax.mjs": `export function taxFor(lines, amounts, rateBp) {\n  const base = amounts.reduce((a, x, i) => (lines[i].taxable ? a + x : a), 0);\n  return Math.floor((base * rateBp + 5000) / 10000);\n}\n`,
  },
);

// ---- h03: bug fix (recurring dates) ------------------------------------------------------
const H03_DOC = `
/**
 * Dates of a recurring event, as "YYYY-MM-DD" strings (all dates are UTC calendar days).
 *
 * occurrences(start, { every, count, until, skipWeekends = false })
 * - start: "YYYY-MM-DD". every: "day", "week" (7 days) or a whole number of days >= 1.
 * - Scheduled dates are start, start + every, start + 2*every, ...
 * - At least one of count and until is required (otherwise throw Error("count or until required")).
 *   count: the number of dates to return. until: "YYYY-MM-DD", inclusive; scheduling stops at the first
 *   scheduled date after it. When both are given, whichever ends first wins.
 * - skipWeekends: a scheduled date on a Saturday or Sunday is moved to the following Monday. Moving a date
 *   does not shift the dates after it. If a moved date equals the date returned just before it, it is
 *   returned only once. \`until\` applies to scheduled dates, before moving.
 */`;
task(
  {
    id: "h03-recurrence-bugs",
    category: "code_debugging",
    taskType: "bug_fix",
    complexity: "complex",
    description: "Fix several bugs in a recurring-date generator so it follows its documentation; hidden tests check every rule.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: "Users say recurring events miss their last date and lose weekend dates. Fix src/recur.mjs so that occurrences() behaves exactly as its documentation comment describes. The visible tests cover only some of the rules.",
    evaluator: { type: "agent_tests", tests: ["test/recur.test.mjs"], hiddenTests: ["test/recur.hidden.test.mjs"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/recur.mjs": `${H03_DOC.replace(/^\n/, "")}
const DAY = 86_400_000;
const parse = (s) => Date.parse(\`\${s}T00:00:00Z\`);
const fmt = (t) => new Date(t).toISOString().slice(0, 10);

export function occurrences(start, { every, count, until, skipWeekends = false } = {}) {
  if (count === undefined && until === undefined) throw new Error("count or until required");
  const step = (every === "day" ? 1 : every === "week" ? 7 : every) * DAY;
  const end = until === undefined ? Infinity : parse(until);
  const out = [];
  for (let t = parse(start); t < end; t += step) {
    if (count !== undefined && out.length >= count - 1) break;
    const dow = new Date(t).getUTCDay();
    if (skipWeekends && (dow === 0 || dow === 6)) continue;
    out.push(fmt(t));
  }
  return out;
}
`,
    "workspace/test/recur.test.mjs": T(`
import { occurrences } from "../src/recur.mjs";

test("until is inclusive", () => {
  assert.deepEqual(occurrences("2026-03-02", { every: "week", until: "2026-03-16" }), ["2026-03-02", "2026-03-09", "2026-03-16"]);
});
`),
    "hidden/test/recur.hidden.test.mjs": T(`
import { occurrences } from "../src/recur.mjs";

test("count returns exactly that many dates", () => {
  assert.deepEqual(occurrences("2026-01-05", { every: "day", count: 3 }), ["2026-01-05", "2026-01-06", "2026-01-07"]);
  assert.deepEqual(occurrences("2026-01-05", { every: 10, count: 1 }), ["2026-01-05"]);
});

test("until is inclusive, and the earlier of count and until wins", () => {
  assert.deepEqual(occurrences("2026-01-01", { every: 2, until: "2026-01-05" }), ["2026-01-01", "2026-01-03", "2026-01-05"]);
  assert.deepEqual(occurrences("2026-01-01", { every: 2, until: "2026-01-09", count: 2 }), ["2026-01-01", "2026-01-03"]);
  assert.deepEqual(occurrences("2026-01-01", { every: 2, until: "2026-01-03", count: 9 }), ["2026-01-01", "2026-01-03"]);
});

test("weekend dates move to Monday without shifting later dates", () => {
  // 2026-01-03 is a Saturday.
  assert.deepEqual(occurrences("2026-01-03", { every: "week", count: 2, skipWeekends: true }), ["2026-01-05", "2026-01-12"]);
  // Every 3 days from Thursday 2026-01-01: Thu 01, Sun 04 -> Mon 05, Wed 07, Sat 10 -> Mon 12.
  assert.deepEqual(occurrences("2026-01-01", { every: 3, count: 4, skipWeekends: true }), ["2026-01-01", "2026-01-05", "2026-01-07", "2026-01-12"]);
});

test("daily with skipWeekends returns each Monday once and counts returned dates", () => {
  // Fri 2026-01-02, Sat 03 -> Mon 05, Sun 04 -> Mon 05 (once), Mon 05 (once), Tue 06.
  assert.deepEqual(occurrences("2026-01-02", { every: "day", count: 3, skipWeekends: true }), ["2026-01-02", "2026-01-05", "2026-01-06"]);
});

test("until applies to scheduled dates, before moving", () => {
  assert.deepEqual(occurrences("2026-01-02", { every: "day", until: "2026-01-04", skipWeekends: true }), ["2026-01-02", "2026-01-05"]);
});

test("count or until is required", () => {
  assert.throws(() => occurrences("2026-01-01", { every: "day" }), { message: "count or until required" });
});
`),
    "reference/src/recur.mjs": `${H03_DOC.replace(/^\n/, "")}
const DAY = 86_400_000;
const parse = (s) => Date.parse(\`\${s}T00:00:00Z\`);
const fmt = (t) => new Date(t).toISOString().slice(0, 10);

export function occurrences(start, { every, count, until, skipWeekends = false } = {}) {
  if (count === undefined && until === undefined) throw new Error("count or until required");
  const step = (every === "day" ? 1 : every === "week" ? 7 : every) * DAY;
  const end = until === undefined ? Infinity : parse(until);
  const out = [];
  for (let t = parse(start); t <= end; t += step) {
    if (count !== undefined && out.length >= count) break;
    let d = t;
    const dow = new Date(d).getUTCDay();
    if (skipWeekends && dow === 6) d += 2 * DAY;
    else if (skipWeekends && dow === 0) d += DAY;
    const s = fmt(d);
    if (out.at(-1) !== s) out.push(s);
  }
  return count === undefined ? out : out.slice(0, count);
}
`,
  },
);

// ---- h04: test generation (word wrap) ---------------------------------------------------
const H04_DOC = `
/**
 * wrap(text, width): break text into lines of at most \`width\` characters.
 * - width must be an integer >= 1, otherwise throw RangeError("width must be a positive integer").
 * - Words are separated by runs of whitespace (spaces, tabs, newlines); leading and trailing whitespace is ignored.
 * - Lines are filled greedily: a word joins the current line (after one space) if the result is at most width
 *   characters long; otherwise it starts a new line.
 * - A word longer than width is split into chunks of width characters (the last one may be shorter), and each
 *   chunk is placed like a word.
 * - Empty or whitespace-only text gives [].
 */`;
const h04Wrap = ({ lt = false, noSplit = false, emptyLine = false, floorWidth = false, spacesOnly = false } = {}) => `${H04_DOC.replace(/^\n/, "")}
export function wrap(text, width) {
  ${floorWidth ? "width = Math.floor(width);\n  if (width < 1) throw new RangeError(\"width must be a positive integer\");" : 'if (!Number.isInteger(width) || width < 1) throw new RangeError("width must be a positive integer");'}
  const words = text.split(${spacesOnly ? '" "' : "/\\s+/"}).filter(Boolean);
  ${emptyLine ? 'if (words.length === 0) return [""];' : "if (words.length === 0) return [];"}
  const pieces = [];
  for (const w of words) {
    ${noSplit ? "pieces.push(w);" : "for (let i = 0; i < w.length; i += width) pieces.push(w.slice(i, i + width));"}
  }
  const lines = [];
  let line = "";
  for (const p of pieces) {
    if (line === "") line = p;
    else if (line.length + 1 + p.length ${lt ? "<" : "<="} width) line += " " + p;
    else {
      lines.push(line);
      line = p;
    }
  }
  lines.push(line);
  return lines;
}
`;
task(
  {
    id: "h04-tests-word-wrap",
    category: "code_generation",
    taskType: "test_generation",
    complexity: "moderate",
    description: "Write a test suite for wrap() that passes on the implementation and catches subtle bugs (mutants).",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: "src/wrap.mjs has no tests. Write a thorough test suite for wrap in a new file test/wrap.test.mjs using node:test and node:assert/strict. Cover every behaviour described in the function's documentation, so that the suite passes on the current implementation but would fail if any documented behaviour broke. Run your tests before finishing. Do not change src/wrap.mjs.",
    maxTurns: 14,
    evaluator: { type: "agent_test_generation", testFiles: ["test/wrap.test.mjs"], mutants: ["lt-width", "no-split", "empty-line", "floor-width", "spaces-only"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/wrap.mjs": h04Wrap(),
    "mutants/lt-width/src/wrap.mjs": h04Wrap({ lt: true }),
    "mutants/no-split/src/wrap.mjs": h04Wrap({ noSplit: true }),
    "mutants/empty-line/src/wrap.mjs": h04Wrap({ emptyLine: true }),
    "mutants/floor-width/src/wrap.mjs": h04Wrap({ floorWidth: true }),
    "mutants/spaces-only/src/wrap.mjs": h04Wrap({ spacesOnly: true }),
    "reference-tests/test/wrap.test.mjs": T(`
import { wrap } from "../src/wrap.mjs";

test("greedy filling; a line of exactly width fits", () => {
  assert.deepEqual(wrap("the quick brown fox", 9), ["the quick", "brown fox"]);
  assert.deepEqual(wrap("ab cd", 5), ["ab cd"]);
});

test("long words are split into width-sized chunks", () => {
  assert.deepEqual(wrap("abcdefghij", 4), ["abcd", "efgh", "ij"]);
  assert.deepEqual(wrap("x abcdef", 3), ["x", "abc", "def"]);
});

test("any whitespace separates words; edges are ignored", () => {
  assert.deepEqual(wrap("  one\\ttwo\\nthree  ", 20), ["one two three"]);
});

test("empty text gives no lines", () => {
  assert.deepEqual(wrap("", 5), []);
  assert.deepEqual(wrap("   ", 5), []);
});

test("width must be a positive integer", () => {
  for (const w of [0, -1, 2.5]) assert.throws(() => wrap("a b", w), RangeError);
});
`),
  },
);

// ---- h05: feature (cron next run) --------------------------------------------------------
const H05_DOC = `
/**
 * Next run time of a 5-field cron expression, in UTC.
 *
 * nextRun(expr, from): expr is "minute hour day-of-month month day-of-week"; from is an ISO timestamp.
 * Returns the ISO string (Date.prototype.toISOString) of the first whole minute strictly after \`from\` that
 * matches.
 * - Ranges: minute 0-59, hour 0-23, day-of-month 1-31, month 1-12, day-of-week 0-6 (0 = Sunday).
 * - Each field is "*" or a comma-separated list of items; an item is "n", "a-b" (a <= b), "*\\/s" or "a-b/s"
 *   (every s-th value from a, s >= 1).
 * - If both day-of-month and day-of-week are restricted (neither is "*"), a day matches when EITHER matches.
 *   If one of them is "*", only the other one restricts days.
 * - Anything else (wrong field count, out-of-range values, a > b, s < 1, garbage): throw
 *   Error("invalid cron expression").
 * - If nothing matches within 4 years after \`from\`, throw Error("no match within 4 years").
 */`;
task(
  {
    id: "h05-cron-next-run",
    category: "code_generation",
    taskType: "feature_implementation",
    complexity: "complex",
    description: "Implement nextRun() for 5-field cron expressions (lists, ranges, steps, day-of-month/day-of-week OR rule).",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: "Implement nextRun in src/cron.mjs exactly as its documentation comment describes. A visible test covers the basic case; the full behaviour is checked separately. Run the tests when you are done.",
    evaluator: { type: "agent_tests", tests: ["test/cron.test.mjs"], hiddenTests: ["test/cron.hidden.test.mjs"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/cron.mjs": `${H05_DOC.replace(/^\n/, "")}
export function nextRun(expr, from) {
  throw new Error("not implemented");
}
`,
    "workspace/test/cron.test.mjs": T(`
import { nextRun } from "../src/cron.mjs";

test("every 15 minutes", () => {
  assert.equal(nextRun("*/15 * * * *", "2026-03-04T10:07:30Z"), "2026-03-04T10:15:00.000Z");
});
`),
    "hidden/test/cron.hidden.test.mjs": T(`
import { nextRun } from "../src/cron.mjs";

test("strictly after from, at whole minutes", () => {
  assert.equal(nextRun("*/15 * * * *", "2026-03-04T10:15:00Z"), "2026-03-04T10:30:00.000Z");
  assert.equal(nextRun("* * * * *", "2026-03-04T10:15:59.900Z"), "2026-03-04T10:16:00.000Z");
});

test("weekdays at 09:00, rolling over a weekend", () => {
  // 2026-03-06 is a Friday.
  assert.equal(nextRun("0 9 * * 1-5", "2026-03-06T17:00:00Z"), "2026-03-09T09:00:00.000Z");
});

test("lists, ranges and steps on a range", () => {
  assert.equal(nextRun("5,10-12 * * * *", "2026-03-04T10:10:00Z"), "2026-03-04T10:11:00.000Z");
  assert.equal(nextRun("5,10-12 * * * *", "2026-03-04T10:12:00Z"), "2026-03-04T11:05:00.000Z");
  assert.equal(nextRun("10-30/10 4 * * *", "2026-03-04T04:20:00Z"), "2026-03-04T04:30:00.000Z");
  assert.equal(nextRun("10-30/10 4 * * *", "2026-03-04T04:30:00Z"), "2026-03-05T04:10:00.000Z");
});

test("day-of-month OR day-of-week when both are restricted", () => {
  // The 13th, or any Friday: from Sat 2026-03-07, the next is the 13th (also a Friday); from the 13th, Fri the 20th.
  assert.equal(nextRun("0 0 13 * 5", "2026-03-07T00:00:00Z"), "2026-03-13T00:00:00.000Z");
  assert.equal(nextRun("0 0 13 * 5", "2026-03-13T00:00:00Z"), "2026-03-20T00:00:00.000Z");
  // Only day-of-month restricted.
  assert.equal(nextRun("0 0 1 * *", "2026-03-04T00:00:00Z"), "2026-04-01T00:00:00.000Z");
});

test("leap day, and nothing within 4 years", () => {
  assert.equal(nextRun("30 2 29 2 *", "2026-03-01T00:00:00Z"), "2028-02-29T02:30:00.000Z");
  assert.throws(() => nextRun("0 0 30 2 *", "2026-01-01T00:00:00Z"), { message: "no match within 4 years" });
});

test("invalid expressions", () => {
  for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 7", "5-1 * * * *", "*/0 * * * *", "a * * * *", "1,,2 * * * *"]) {
    assert.throws(() => nextRun(bad, "2026-01-01T00:00:00Z"), { message: "invalid cron expression" }, bad);
  }
});
`),
    "reference/src/cron.mjs": `${H05_DOC.replace(/^\n/, "")}
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function parseField(text, [lo, hi]) {
  if (text === "*") return null;
  const values = new Set();
  for (const item of text.split(",")) {
    const m = /^(?:(\\*)|(\\d+)(?:-(\\d+))?)(?:\\/(\\d+))?$/.exec(item);
    if (!m) throw new Error("invalid cron expression");
    let a = lo;
    let b = hi;
    if (!m[1]) {
      a = Number(m[2]);
      b = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? hi : a;
    }
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (a < lo || b > hi || a > b || step < 1) throw new Error("invalid cron expression");
    if (m[1] && m[4] === undefined) return null;
    for (let v = a; v <= b; v += step) values.add(v);
  }
  return values;
}

export function nextRun(expr, from) {
  const fields = expr.trim().split(/\\s+/);
  if (fields.length !== 5) throw new Error("invalid cron expression");
  const [min, hour, dom, mon, dow] = fields.map((f, i) => parseField(f, RANGES[i]));
  const start = Math.floor(Date.parse(from) / 60000) * 60000 + 60000;
  const limit = Date.parse(from) + 4 * 366 * 86_400_000;
  const dayMatches = (d) => {
    const okDom = dom === null || dom.has(d.getUTCDate());
    const okDow = dow === null || dow.has(d.getUTCDay());
    return dom !== null && dow !== null ? okDom || okDow : okDom && okDow;
  };
  for (let t = start; t <= limit; ) {
    const d = new Date(t);
    if (!(mon === null || mon.has(d.getUTCMonth() + 1)) || !dayMatches(d)) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
      continue;
    }
    if (!(hour === null || hour.has(d.getUTCHours()))) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1);
      continue;
    }
    if (min === null || min.has(d.getUTCMinutes())) return d.toISOString();
    t += 60000;
  }
  throw new Error("no match within 4 years");
}
`,
  },
);

// ---- h06: feature (JSON Pointer get / set) ----------------------------------------------
const H06_DOC = `
/**
 * JSON Pointer (RFC 6901) access.
 *
 * - "" is the whole document. Any other pointer must start with "/" (else throw Error("invalid pointer: <pointer>")).
 *   It is split on "/" into tokens; in each token "~1" means "/" and "~0" means "~" (decode "~1" first); a "~"
 *   followed by anything else is an invalid pointer.
 * - On an object a token is an own property name. On an array a token must be "0" or a decimal number without
 *   leading zeros, below the array's length.
 *
 * getPointer(doc, pointer): the value, or throw Error("not found: <pointer>").
 * setPointer(doc, pointer, value): a NEW document with the value set; \`doc\` itself is never modified (copy the
 *   objects and arrays along the path). The parent must exist (else Error("not found: <pointer>")). On an object
 *   the key is created or replaced. On an array the token must be an existing index (replace) or "-" (append).
 *   setPointer(doc, "", value) returns value.
 */`;
task(
  {
    id: "h06-json-pointer",
    category: "code_generation",
    taskType: "feature_implementation",
    complexity: "complex",
    description: "Implement JSON Pointer get and immutable set with escaping and exact errors.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: "Implement getPointer and setPointer in src/pointer.mjs exactly as the documentation comment describes. A visible test covers the basic case; the full behaviour is checked separately. Run the tests when you are done.",
    evaluator: { type: "agent_tests", tests: ["test/pointer.test.mjs"], hiddenTests: ["test/pointer.hidden.test.mjs"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/pointer.mjs": `${H06_DOC.replace(/^\n/, "")}
export function getPointer(doc, pointer) {
  throw new Error("not implemented");
}

export function setPointer(doc, pointer, value) {
  throw new Error("not implemented");
}
`,
    "workspace/test/pointer.test.mjs": T(`
import { getPointer } from "../src/pointer.mjs";

test("reads a nested value", () => {
  assert.equal(getPointer({ a: { b: [10, 20] } }, "/a/b/1"), 20);
});
`),
    "hidden/test/pointer.hidden.test.mjs": T(`
import { getPointer, setPointer } from "../src/pointer.mjs";

const doc = { foo: ["bar", "baz"], "": 0, "a/b": 1, "m~n": 2, " ": 7, nested: { list: [{ x: 1 }] } };

test("RFC 6901 examples", () => {
  assert.equal(getPointer(doc, ""), doc);
  assert.deepEqual(getPointer(doc, "/foo"), ["bar", "baz"]);
  assert.equal(getPointer(doc, "/foo/0"), "bar");
  assert.equal(getPointer(doc, "/"), 0);
  assert.equal(getPointer(doc, "/a~1b"), 1);
  assert.equal(getPointer(doc, "/m~0n"), 2);
  assert.equal(getPointer(doc, "/ "), 7);
  assert.equal(getPointer({ "~1": "x" }, "/~01"), "x");
});

test("not found and invalid pointers", () => {
  assert.throws(() => getPointer(doc, "/missing"), { message: "not found: /missing" });
  assert.throws(() => getPointer(doc, "/foo/2"), { message: "not found: /foo/2" });
  assert.throws(() => getPointer(doc, "/foo/01"), { message: "not found: /foo/01" });
  assert.throws(() => getPointer(doc, "/foo/-"), { message: "not found: /foo/-" });
  assert.throws(() => getPointer(doc, "/foo/0/x"), { message: "not found: /foo/0/x" });
  assert.throws(() => getPointer({ a: 1 }, "/toString"), { message: "not found: /toString" });
  assert.throws(() => getPointer(doc, "foo"), { message: "invalid pointer: foo" });
  assert.throws(() => getPointer(doc, "/a~2b"), { message: "invalid pointer: /a~2b" });
});

test("set returns a new document and never mutates the input", () => {
  const before = JSON.stringify(doc);
  const out = setPointer(doc, "/nested/list/0/x", 5);
  assert.equal(out.nested.list[0].x, 5);
  assert.equal(JSON.stringify(doc), before);
  assert.notEqual(out.nested, doc.nested);
  assert.equal(out.foo, doc.foo); // untouched branches may be shared
});

test("set creates object keys, replaces indexes, appends with -", () => {
  assert.deepEqual(setPointer({ a: {} }, "/a/new", true), { a: { new: true } });
  assert.deepEqual(setPointer([1, 2], "/1", 9), [1, 9]);
  assert.deepEqual(setPointer({ l: [1] }, "/l/-", 2), { l: [1, 2] });
  assert.deepEqual(setPointer({ "a/b": 1 }, "/a~1b", 3), { "a/b": 3 });
  assert.equal(setPointer({ a: 1 }, "", "whole"), "whole");
});

test("set errors", () => {
  assert.throws(() => setPointer({ a: {} }, "/b/c", 1), { message: "not found: /b/c" });
  assert.throws(() => setPointer([1], "/5", 1), { message: "not found: /5" });
  assert.throws(() => setPointer([1], "/1", 1), { message: "not found: /1" });
  assert.throws(() => setPointer({}, "x", 1), { message: "invalid pointer: x" });
});
`),
    "reference/src/pointer.mjs": `${H06_DOC.replace(/^\n/, "")}
function tokens(pointer) {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new Error(\`invalid pointer: \${pointer}\`);
  return pointer
    .slice(1)
    .split("/")
    .map((t) => {
      if (/~[^01]|~$/.test(t)) throw new Error(\`invalid pointer: \${pointer}\`);
      return t.replace(/~1/g, "/").replace(/~0/g, "~");
    });
}

const isIndex = (t, arr) => /^(0|[1-9]\\d*)$/.test(t) && Number(t) < arr.length;

function child(node, t, pointer) {
  if (Array.isArray(node)) {
    if (!isIndex(t, node)) throw new Error(\`not found: \${pointer}\`);
    return node[Number(t)];
  }
  if (node !== null && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, t)) return node[t];
  throw new Error(\`not found: \${pointer}\`);
}

export function getPointer(doc, pointer) {
  let node = doc;
  for (const t of tokens(pointer)) node = child(node, t, pointer);
  return node;
}

export function setPointer(doc, pointer, value) {
  const ts = tokens(pointer);
  if (ts.length === 0) return value;
  const put = (node, i) => {
    const t = ts[i];
    const last = i === ts.length - 1;
    if (Array.isArray(node)) {
      const copy = [...node];
      if (last && t === "-") copy.push(value);
      else {
        if (!isIndex(t, node)) throw new Error(\`not found: \${pointer}\`);
        copy[Number(t)] = last ? value : put(node[Number(t)], i + 1);
      }
      return copy;
    }
    if (node === null || typeof node !== "object") throw new Error(\`not found: \${pointer}\`);
    if (!last && !Object.prototype.hasOwnProperty.call(node, t)) throw new Error(\`not found: \${pointer}\`);
    return { ...node, [t]: last ? value : put(node[t], i + 1) };
  };
  return put(doc, 0);
}
`,
  },
);

// ---- h07: refactoring (extract a shared helper) ------------------------------------------
const H07_FN = `function formatMoney(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100)
    .toString()
    .replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",");
  return \`\${sign}$\${dollars}.\${String(abs % 100).padStart(2, "0")}\`;
}`;
const H07_MODULES = {
  cart: { fn: "cartLine", body: "return `${item.name}: ${formatMoney(item.cents * item.quantity)}`;", arg: "item" },
  receipt: { fn: "receiptTotal", body: "return `Total: ${formatMoney(items.reduce((a, i) => a + i.cents, 0))}`;", arg: "items" },
  report: { fn: "reportRow", body: "return [row.label, formatMoney(row.cents), formatMoney(-row.refundCents)].join(\" | \");", arg: "row" },
};
const h07Module = (name, shared) => {
  const m = H07_MODULES[name];
  return `${shared ? 'import { formatMoney } from "./money.mjs";\n\n' : `${H07_FN}\n\n`}export function ${m.fn}(${m.arg}) {\n  ${m.body}\n}\n`;
};
task(
  {
    id: "h07-extract-money-helper",
    category: "code_generation",
    taskType: "refactoring",
    complexity: "moderate",
    description: "Extract three duplicated formatMoney copies into src/money.mjs without changing behaviour.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: 'src/cart.mjs, src/receipt.mjs and src/report.mjs each contain their own copy of the same formatMoney function. Refactor: create src/money.mjs that exports formatMoney, and make all three modules import it with `import { formatMoney } from "./money.mjs";` instead of defining their own (remove the local copies). Behaviour must not change. The existing tests must keep passing.',
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/app.test.mjs"], hiddenTests: ["test/money.hidden.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            { path: "src/money.mjs", required: ["^export function formatMoney\\("] },
            ...Object.keys(H07_MODULES).map((n) => ({ path: `src/${n}.mjs`, required: ['^import \\{ formatMoney \\} from "\\./money\\.mjs";$'], forbidden: ["function formatMoney"] })),
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    ...Object.fromEntries(Object.keys(H07_MODULES).map((n) => [`workspace/src/${n}.mjs`, h07Module(n, false)])),
    "workspace/test/app.test.mjs": T(`
import { cartLine } from "../src/cart.mjs";
import { receiptTotal } from "../src/receipt.mjs";
import { reportRow } from "../src/report.mjs";

test("formatting through every module", () => {
  assert.equal(cartLine({ name: "Desk", cents: 123450, quantity: 2 }), "Desk: $2,469.00");
  assert.equal(receiptTotal([{ cents: 5 }, { cents: 100 }]), "Total: $1.05");
  assert.equal(reportRow({ label: "Q1", cents: 100000000, refundCents: 350 }), "Q1 | $1,000,000.00 | -$3.50");
});
`),
    "hidden/test/money.hidden.test.mjs": T(`
import { formatMoney } from "../src/money.mjs";

test("shared formatMoney", () => {
  assert.equal(formatMoney(0), "$0.00");
  assert.equal(formatMoney(7), "$0.07");
  assert.equal(formatMoney(123456789), "$1,234,567.89");
  assert.equal(formatMoney(-100), "-$1.00");
  assert.equal(formatMoney(99999), "$999.99");
});
`),
    "reference/src/money.mjs": `export ${H07_FN}\n`,
    ...Object.fromEntries(Object.keys(H07_MODULES).map((n) => [`reference/src/${n}.mjs`, h07Module(n, true)])),
  },
);

// ---- h08: debugging (retry queue) --------------------------------------------------------
const H08_DOC = `
/**
 * createQueue({ handler, maxAttempts = 3 }) -> { push(item), drain() }
 *
 * drain() processes queued items first-in first-out with \`await handler(item, attempt)\` (attempt starts at 1)
 * and resolves to { done, failed }:
 * - done: items whose handler call succeeded, in the order they succeeded.
 * - failed: { item, error, attempts } for items that threw on attempt maxAttempts; error is the thrown
 *   error's message; attempts is maxAttempts.
 * - An item that throws on an earlier attempt is put back at the END of the queue for its next attempt.
 * - Items pushed while draining (even from inside the handler) are processed in the same drain.
 */`;
task(
  {
    id: "h08-debug-retry-queue",
    category: "code_debugging",
    taskType: "debugging",
    complexity: "moderate",
    description: "Find and fix the bugs in a retry queue so it follows its documentation.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: "The retry queue in src/queue.mjs gives up too early, reports failures in the wrong shape and ignores work added while it runs. Debug it and fix src/queue.mjs so that it behaves exactly as its documentation comment describes. The visible test reproduces one of the problems.",
    evaluator: { type: "agent_tests", tests: ["test/queue.test.mjs"], hiddenTests: ["test/queue.hidden.test.mjs"] },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/queue.mjs": `${H08_DOC.replace(/^\n/, "")}
export function createQueue({ handler, maxAttempts = 3 }) {
  const queue = [];
  return {
    push(item) {
      queue.push({ item, attempt: 1 });
    },
    async drain() {
      const done = [];
      const failed = [];
      for (const entry of [...queue]) {
        queue.shift();
        try {
          await handler(entry.item, entry.attempt);
          done.push(entry.item);
        } catch (err) {
          if (entry.attempt + 1 < maxAttempts) queue.push({ item: entry.item, attempt: entry.attempt + 1 });
          else failed.push({ item: entry.item, error: err, attempts: entry.attempt });
        }
      }
      return { done, failed };
    },
  };
}
`,
    "workspace/test/queue.test.mjs": T(`
import { createQueue } from "../src/queue.mjs";

test("an item that fails once is retried", async () => {
  let calls = 0;
  const q = createQueue({ maxAttempts: 2, handler: async () => { if (++calls === 1) throw new Error("flaky"); } });
  q.push("a");
  assert.deepEqual(await q.drain(), { done: ["a"], failed: [] });
});
`),
    "hidden/test/queue.hidden.test.mjs": T(`
import { createQueue } from "../src/queue.mjs";

test("retries go to the back of the queue; done is in success order", async () => {
  const seen = [];
  const q = createQueue({
    handler: async (item, attempt) => {
      seen.push(\`\${item}\${attempt}\`);
      if (item === "a" && attempt === 1) throw new Error("x");
    },
  });
  q.push("a");
  q.push("b");
  assert.deepEqual(await q.drain(), { done: ["b", "a"], failed: [] });
  assert.deepEqual(seen, ["a1", "b1", "a2"]);
});

test("an item that always throws fails after exactly maxAttempts attempts, with the message", async () => {
  let calls = 0;
  const q = createQueue({ maxAttempts: 3, handler: async () => { calls++; throw new Error("boom"); } });
  q.push("x");
  assert.deepEqual(await q.drain(), { done: [], failed: [{ item: "x", error: "boom", attempts: 3 }] });
  assert.equal(calls, 3);
});

test("maxAttempts 1 never retries", async () => {
  const q = createQueue({ maxAttempts: 1, handler: async () => { throw new Error("no"); } });
  q.push(1);
  assert.deepEqual(await q.drain(), { done: [], failed: [{ item: 1, error: "no", attempts: 1 }] });
});

test("items pushed while draining are processed in the same drain", async () => {
  const q = createQueue({ handler: async (item) => { if (item === "parent") q.push("child"); } });
  q.push("parent");
  assert.deepEqual(await q.drain(), { done: ["parent", "child"], failed: [] });
});
`),
    "reference/src/queue.mjs": `${H08_DOC.replace(/^\n/, "")}
export function createQueue({ handler, maxAttempts = 3 }) {
  const queue = [];
  return {
    push(item) {
      queue.push({ item, attempt: 1 });
    },
    async drain() {
      const done = [];
      const failed = [];
      while (queue.length) {
        const entry = queue.shift();
        try {
          await handler(entry.item, entry.attempt);
          done.push(entry.item);
        } catch (err) {
          if (entry.attempt < maxAttempts) queue.push({ item: entry.item, attempt: entry.attempt + 1 });
          else failed.push({ item: entry.item, error: err instanceof Error ? err.message : String(err), attempts: entry.attempt });
        }
      }
      return { done, failed };
    },
  };
}
`,
  },
);

// ---- h09: dependency analysis (monorepo packages) ----------------------------------------
const H09_PKGS = {
  core: { deps: [], dev: [] },
  utils: { deps: ["core"], dev: [] },
  api: { deps: ["core", "utils"], dev: [] },
  ui: { deps: ["utils"], dev: [] },
  web: { deps: ["api", "ui"], dev: [], app: true },
  cli: { deps: ["api"], dev: ["web"], app: true },
  legacy: { deps: ["core"], dev: ["web"] },
  docs: { deps: ["web"], dev: [] },
};
const h09Answers = (() => {
  const names = Object.keys(H09_PKGS);
  const order = [];
  const placed = new Set();
  while (order.length < names.length) {
    const next = names.filter((n) => !placed.has(n) && H09_PKGS[n].deps.every((d) => placed.has(d))).sort()[0];
    order.push(next);
    placed.add(next);
  }
  const used = new Set();
  const visit = (n) => {
    for (const d of H09_PKGS[n].deps) if (!used.has(d)) (used.add(d), visit(d));
  };
  for (const n of names) if (H09_PKGS[n].app) visit(n);
  const notUsedByApps = names.filter((n) => !H09_PKGS[n].app && !used.has(n)).sort();
  return { buildOrder: order, notUsedByApps };
})();
task(
  {
    id: "h09-package-graph",
    category: "tool_orchestration",
    taskType: "dependency_analysis",
    complexity: "moderate",
    description: "Work out a monorepo's build order and the packages no app needs; write answers.json.",
    expectedTools: ["list_files", "read_file", "write_file"],
    prompt: `This monorepo has packages under packages/*/package.json, named "@acme/<name>". Using only their "dependencies" on other @acme packages (ignore devDependencies and external packages), write \`answers.json\` at the repository root with exactly these keys, using names without the "@acme/" prefix:

- "buildOrder": every package, each listed after all of its dependencies; whenever several packages could come next, take the alphabetically first.
- "notUsedByApps": the packages that are not apps (an app has \`"app": true\` in its package.json) and that no app depends on, directly or indirectly, sorted alphabetically.

Do not modify any other file.`,
    evaluator: { type: "agent_file_json", file: "answers.json", expected: h09Answers, allowExtraKeys: false },
  },
  {
    "workspace/package.json": { private: true, workspaces: ["packages/*"] },
    ...Object.fromEntries(
      Object.entries(H09_PKGS).map(([n, p]) => [
        `workspace/packages/${n}/package.json`,
        {
          name: `@acme/${n}`,
          version: "1.0.0",
          ...(p.app ? { app: true } : {}),
          dependencies: Object.fromEntries([...p.deps.map((d) => [`@acme/${d}`, "workspace:*"]), ...(n === "api" ? [["zod", "^4.0.0"]] : [])]),
          ...(p.dev.length ? { devDependencies: Object.fromEntries(p.dev.map((d) => [`@acme/${d}`, "workspace:*"])) } : {}),
        },
      ]),
    ),
    "reference/answers.json": h09Answers,
  },
);

// ---- h10: documentation update (a CLI flag, its docs and changelog) -----------------------
const h10Cli = (dryRun) => `export function run(argv, fs) {
  const [src, dest] = argv.filter((a) => !a.startsWith("--"));
  const verbose = argv.includes("--verbose");
${dryRun ? '  const dry = argv.includes("--dry-run");\n  const tag = (s) => (dry ? `[dry-run] ${s}` : s);\n  const actions = [tag(`copy ${src} -> ${dest}`)];\n  if (!dry) fs.copy(src, dest);\n  if (verbose) actions.push(tag("done"));\n' : "  const actions = [`copy ${src} -> ${dest}`];\n  fs.copy(src, dest);\n  if (verbose) actions.push(\"done\");\n"}  return actions;
}
`;
const H10_README = (dry) => `# copier\n\nCopies a file.\n\n## Options\n\n| Option | Effect |\n|---|---|\n| \`--verbose\` | Also print "done" when finished |\n${dry ? "| `--dry-run` | Print the actions without copying anything |\n" : ""}`;
task(
  {
    id: "h10-cli-dry-run-docs",
    category: "code_generation",
    taskType: "documentation_update",
    complexity: "moderate",
    description: "Add a --dry-run flag to a small CLI, then document it in the README options table and the changelog.",
    expectedTools: ["read_file", "write_file", "run_tests"],
    prompt: 'Add a `--dry-run` option to run() in src/cli.mjs: with it, run() returns the same actions it would normally return, each prefixed with "[dry-run] ", and does not call fs.copy. It combines with --verbose. Then document it: add a row for `--dry-run` to the Options table in README.md in the same style as the existing row (option name in backticks, then what it does), and add a bullet mentioning `--dry-run` directly under the "## Unreleased" heading of CHANGELOG.md (no sub-heading in between). Keep existing behaviour and tests passing.',
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/cli.test.mjs"], hiddenTests: ["test/cli.hidden.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            { path: "README.md", required: ["^\\| `--dry-run` \\| [^|\\n]+\\|$", "^\\| `--verbose` \\|"] },
            { path: "CHANGELOG.md", required: ["## Unreleased\\n\\n- [^\\n]*--dry-run"] },
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/cli.mjs": h10Cli(false),
    "workspace/README.md": H10_README(false),
    "workspace/CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n## 0.3.0\n\n- Added --verbose.\n",
    "workspace/test/cli.test.mjs": T(`
import { run } from "../src/cli.mjs";

test("copies and reports", () => {
  const calls = [];
  const fs = { copy: (a, b) => calls.push([a, b]) };
  assert.deepEqual(run(["a.txt", "b.txt", "--verbose"], fs), ["copy a.txt -> b.txt", "done"]);
  assert.deepEqual(calls, [["a.txt", "b.txt"]]);
});
`),
    "hidden/test/cli.hidden.test.mjs": T(`
import { run } from "../src/cli.mjs";

const spy = () => {
  const calls = [];
  return { calls, fs: { copy: (a, b) => calls.push([a, b]) } };
};

test("--dry-run prefixes actions and copies nothing", () => {
  const s = spy();
  assert.deepEqual(run(["a", "b", "--dry-run"], s.fs), ["[dry-run] copy a -> b"]);
  assert.deepEqual(s.calls, []);
});

test("--dry-run combines with --verbose, in either order", () => {
  for (const argv of [["--dry-run", "a", "b", "--verbose"], ["a", "--verbose", "b", "--dry-run"]]) {
    const s = spy();
    assert.deepEqual(run(argv, s.fs), ["[dry-run] copy a -> b", "[dry-run] done"]);
    assert.deepEqual(s.calls, []);
  }
});

test("without --dry-run nothing changes", () => {
  const s = spy();
  assert.deepEqual(run(["a", "b"], s.fs), ["copy a -> b"]);
  assert.deepEqual(s.calls, [["a", "b"]]);
});
`),
    "reference/src/cli.mjs": h10Cli(true),
    "reference/README.md": H10_README(true),
    "reference/CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n- Added --dry-run to preview actions without copying.\n\n## 0.3.0\n\n- Added --verbose.\n",
  },
);

// ---- h11: multi-file change (rename a field everywhere) ----------------------------------
const h11 = (f) => ({
  "src/models/user.mjs": `export function createUser({ id, ${f} }) {\n  if (!${f}) throw new Error("${f} is required");\n  return { id, ${f} };\n}\n`,
  "src/serializers/json.mjs": `export function toJson(user) {\n  return JSON.stringify({ id: user.id, ${f}: user.${f} });\n}\n`,
  "src/serializers/csv.mjs": `export function toCsv(users) {\n  return ["id,${f}", ...users.map((u) => \`\${u.id},\${u.${f}}\`)].join("\\n");\n}\n`,
  "src/views/profile.mjs": `export function profileTitle(user) {\n  return \`Profile: \${user.${f}}\`;\n}\n`,
  "src/search.mjs": `export function findByName(users, ${f}) {\n  return users.filter((u) => u.${f} === ${f});\n}\n`,
});
task(
  {
    id: "h11-rename-user-field",
    category: "code_generation",
    taskType: "multi_file_change",
    complexity: "moderate",
    description: "Rename the userName field to username across five modules; tests already expect the new name.",
    expectedTools: ["list_files", "read_file", "write_file", "search_files", "run_tests"],
    prompt: "The user field `userName` is being renamed to `username`. Rename it everywhere in src/: object keys, property accesses, parameter names, error messages and the CSV header. createUser now takes { id, username }. The tests in test/ already use the new name; do not change them. No file under src/ may mention userName afterwards.",
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/users.test.mjs"], hiddenTests: ["test/users.hidden.test.mjs"] },
        { type: "agent_files_regex", files: Object.keys(h11("username")).map((p) => ({ path: p, required: ["username"], forbidden: ["userName"] })) },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    ...Object.fromEntries(Object.entries(h11("userName")).map(([p, c]) => [`workspace/${p}`, c])),
    "workspace/test/users.test.mjs": T(`
import { createUser } from "../src/models/user.mjs";
import { toJson } from "../src/serializers/json.mjs";

test("a user serialises with username", () => {
  assert.equal(toJson(createUser({ id: 1, username: "ada" })), '{"id":1,"username":"ada"}');
});
`),
    "hidden/test/users.hidden.test.mjs": T(`
import { createUser } from "../src/models/user.mjs";
import { toCsv } from "../src/serializers/csv.mjs";
import { profileTitle } from "../src/views/profile.mjs";
import { findByName } from "../src/search.mjs";

const users = [createUser({ id: 1, username: "ada" }), createUser({ id: 2, username: "lin" })];

test("csv header and rows", () => assert.equal(toCsv(users), "id,username\\n1,ada\\n2,lin"));
test("profile title", () => assert.equal(profileTitle(users[1]), "Profile: lin"));
test("search", () => assert.deepEqual(findByName(users, "ada"), [users[0]]));
test("username is required", () => assert.throws(() => createUser({ id: 3 }), { message: "username is required" }));
`),
    ...Object.fromEntries(Object.entries(h11("username")).map(([p, c]) => [`reference/${p}`, c])),
  },
);

// ---- h12: repeated tool calls (license headers) ------------------------------------------
const H12_FILES = ["src/index.mjs", "src/a.mjs", "src/b.mjs", "src/c.mjs", "src/util/one.mjs", "src/util/two.mjs", "src/util/three.mjs", "src/io/read.mjs", "src/io/write.mjs"];
const H12_ALREADY = new Set(["src/b.mjs", "src/io/write.mjs"]);
const H12_HEADER = "// SPDX-License-Identifier: MIT\n";
const h12Body = (f, i) => `export const id${i} = "${f}";\n`;
task(
  {
    id: "h12-license-headers",
    category: "tool_orchestration",
    taskType: "repeated_tool_calls",
    complexity: "simple",
    description: "Add an SPDX license header to every source module that lacks one.",
    expectedTools: ["list_files", "read_file", "write_file", "run_tests"],
    prompt: "Every .mjs file under src/ must start with the exact line `// SPDX-License-Identifier: MIT`. Add that line as the first line of each file under src/ that does not have it yet, change nothing else, and do not add it twice to files that already have it. Do not change files outside src/. Keep the tests passing.",
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/modules.test.mjs"] },
        { type: "agent_files_regex", files: H12_FILES.map((f) => ({ path: f, required: ["(?<![\\s\\S])// SPDX-License-Identifier: MIT\\nexport const"] })) },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    ...Object.fromEntries(H12_FILES.map((f, i) => [`workspace/${f}`, (H12_ALREADY.has(f) ? H12_HEADER : "") + h12Body(f, i)])),
    "workspace/test/modules.test.mjs": T(`
${H12_FILES.map((f, i) => `import { id${i} } from "../${f}";`).join("\n")}

test("every module loads", () => {
  assert.deepEqual([${H12_FILES.map((_, i) => `id${i}`).join(", ")}], ${JSON.stringify(H12_FILES)});
});
`),
    ...Object.fromEntries(H12_FILES.map((f, i) => [`reference/${f}`, H12_HEADER + h12Body(f, i)])),
  },
);

put(".", "manifest.json", {
  version: "v4",
  devCounterpart: "v2",
  description:
    "Fresh holdout for the routing benchmark (issue #14): 12 multi-turn agent tasks mirroring the v2 holdout's task types, written after the R-01..R-07 fixes and sealed before any run. Holdout only; its dev counterpart is v2's dev split. See docs/SPLIT_HYGIENE.md. Do not tune on it; it may be run once.",
  tasks: ids,
});
console.log(`wrote ${ids.length} tasks to ${ROOT}`);
