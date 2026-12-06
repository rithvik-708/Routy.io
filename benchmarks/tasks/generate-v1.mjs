// Generator for benchmarks/tasks/v1 (deterministic: seeded PRNG for the long-context data).
// Usage: node benchmarks/tasks/generate-v1.mjs benchmarks/tasks/v1
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";

const ROOT = process.argv[2];
if (!ROOT) throw new Error("usage: gen-tasks.mjs <benchmarks/tasks/v1>");
// Regenerates the committed dataset byte-for-byte. Never edit v1 in place after results exist: create v2.
mkdirSync(ROOT, { recursive: true });

const ids = [];
function put(id, rel, content) {
  const p = join(ROOT, id, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof content === "string" ? content.replace(/^\n/, "") : JSON.stringify(content, null, 2) + "\n");
}
function task(def, files = {}) {
  ids.push(def.id);
  put(def.id, "task.json", def);
  for (const [k, v] of Object.entries(files)) put(def.id, k, v);
}
const ANS = (what) => `\n\nThink it through, then end your reply with a final line of the form \`ANSWER: ${what}\`.`;
const js = (code) => "```js\n" + code.replace(/^\n/, "") + "```\n";
const CODE_REPLY = "Reply with the complete file in a single ```js code block.";

// ---------------------------------------------------------------- DEV
task(
  { id: "d01-chem-symbol", split: "dev", category: "simple_qa", kind: "chat", description: "Element symbol recall.",
    prompt: "What is the chemical symbol for the element tungsten?" + ANS("<symbol>"),
    evaluator: { type: "answer", match: "normalized", expected: "W", caseSensitive: true } },
  { "reference.md": "Tungsten's symbol comes from its other name, wolfram.\nANSWER: W\n", "wrong.md": "ANSWER: Tu\n" },
);

task(
  { id: "d02-race-order", split: "dev", category: "general_reasoning", kind: "chat", description: "Ordering puzzle with a unique solution.",
    prompt: "Four friends — Ana, Ben, Cal and Dee — finished a race in positions 1 to 4 with no ties.\n- Ben finished immediately after Dee.\n- Ana was neither first nor last.\n- Cal finished before Ana.\n- Dee was not first.\n\nWhat was the finishing order, first to last?" + ANS("<name>, <name>, <name>, <name>"),
    evaluator: { type: "answer", match: "normalized", expected: "Cal, Ana, Dee, Ben" } },
  { "reference.md": "Dee must be 3rd so Ben is 4th.\nANSWER: Cal, Ana, Dee, Ben\n", "wrong.md": "ANSWER: Ana, Cal, Dee, Ben\n" },
);

task(
  { id: "d03-shop-total", split: "dev", category: "mathematics", kind: "chat", description: "Unit-price arithmetic.",
    prompt: "A shop sells pencils at 3 for $0.75 and erasers at 2 for $1.10 (single items are sold at the same unit rate). How much, in dollars, do 12 pencils and 7 erasers cost in total?" + ANS("<amount in dollars>"),
    evaluator: { type: "numeric", expected: 6.85, tolerance: 0.001 } },
  { "reference.md": "12 pencils = $3.00, 7 erasers = $3.85.\nANSWER: $6.85\n", "wrong.md": "ANSWER: 6.95\n" },
);

{
  let by7 = 0, by11 = 0, both = 0;
  for (let n = 1; n < 1000; n++) { if (n % 7 === 0) by7++; if (n % 11 === 0) by11++; if (n % 77 === 0) both++; }
  const expected = by7 + by11 - 2 * both;
  task(
    { id: "d04-divisible-count", split: "dev", category: "mathematics", kind: "chat", description: "Inclusion–exclusion counting.",
      prompt: "How many positive integers less than 1000 are divisible by 7 or by 11, but not by both?" + ANS("<integer>"),
      evaluator: { type: "numeric", expected, tolerance: 0 } },
    { "reference.md": `142 + 90 - 2*12\nANSWER: ${expected}\n`, "wrong.md": "ANSWER: 220\n" },
  );
}

task(
  { id: "d05-parse-duration", split: "dev", category: "code_generation", kind: "chat", description: "Implement a strict duration parser.",
    prompt: `Write the JavaScript ES module \`solution.mjs\` (Node 24, no dependencies) exporting \`parseDuration(input)\`.

It converts a duration string to a whole number of seconds:
- The format is up to three components in this order: hours \`h\`, minutes \`m\`, seconds \`s\`, e.g. "1h30m", "45s", "2h", "1h0m5s", "90m", "0s".
- Each component is a non-negative integer (digits only) followed by its unit; each unit appears at most once; at least one component is required.
- No whitespace, signs, decimals or other characters are allowed.
- Any invalid input (including non-strings) must throw an Error.

${CODE_REPLY}`,
    evaluator: { type: "code", solutionFile: "solution.mjs", tests: ["solution.test.mjs"] } },
  {
    "solution.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "./solution.mjs";

test("valid durations", () => {
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("45s"), 45);
  assert.equal(parseDuration("2h"), 7200);
  assert.equal(parseDuration("1h0m5s"), 3605);
  assert.equal(parseDuration("90m"), 5400);
  assert.equal(parseDuration("0s"), 0);
  assert.equal(parseDuration("10h59m59s"), 39599);
});

test("invalid durations throw", () => {
  for (const bad of ["", "1x", "30m1h", "1h1h", "1.5h", "-1h", " 1h", "1h ", "h", "1", "1H", "1h30", 5, null, undefined]) {
    assert.throws(() => parseDuration(bad), Error, String(bad));
  }
});
`,
    "reference.md": js(`
export function parseDuration(input) {
  if (typeof input !== "string") throw new TypeError("expected a string");
  const m = /^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s)?$/.exec(input);
  if (!m || input === "") throw new Error("invalid duration");
  const [, h = "0", mi = "0", s = "0"] = m;
  return Number(h) * 3600 + Number(mi) * 60 + Number(s);
}
`),
    "wrong.md": js(`
export function parseDuration(input) {
  let total = 0;
  for (const [, n, u] of String(input).matchAll(/(\\d+(?:\\.\\d+)?)([hms])/g)) total += Number(n) * { h: 3600, m: 60, s: 1 }[u];
  return total;
}
`),
  },
);

task(
  { id: "d06-merge-intervals", split: "dev", category: "code_generation", kind: "chat", description: "Merge overlapping intervals.",
    prompt: `Write the JavaScript ES module \`solution.mjs\` (Node 24, no dependencies) exporting \`mergeIntervals(intervals)\`.

- \`intervals\` is an array of \`[start, end]\` number pairs with start <= end, in any order.
- Return a NEW array of merged intervals sorted by start. Intervals that overlap or touch (one's end equals the next's start) are merged.
- Do not mutate the input array or its pairs.
- An empty array returns an empty array.

${CODE_REPLY}`,
    evaluator: { type: "code", solutionFile: "solution.mjs", tests: ["solution.test.mjs"] } },
  {
    "solution.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeIntervals } from "./solution.mjs";

test("merges overlapping and touching intervals", () => {
  assert.deepEqual(mergeIntervals([[1, 3], [2, 6], [8, 10], [15, 18]]), [[1, 6], [8, 10], [15, 18]]);
  assert.deepEqual(mergeIntervals([[1, 4], [4, 5]]), [[1, 5]]);
  assert.deepEqual(mergeIntervals([[5, 7], [1, 2], [2, 3], [6, 6]]), [[1, 3], [5, 7]]);
  assert.deepEqual(mergeIntervals([[1, 10], [2, 3], [4, 5]]), [[1, 10]]);
  assert.deepEqual(mergeIntervals([[-5, -1], [-2, 0]]), [[-5, 0]]);
});

test("edge cases", () => {
  assert.deepEqual(mergeIntervals([]), []);
  assert.deepEqual(mergeIntervals([[3, 3]]), [[3, 3]]);
});

test("does not mutate input", () => {
  const input = [[3, 4], [1, 2], [2, 3]];
  const copy = JSON.parse(JSON.stringify(input));
  const out = mergeIntervals(input);
  assert.deepEqual(input, copy);
  assert.notEqual(out, input);
  out[0][0] = 99;
  assert.deepEqual(input, copy);
});
`,
    "reference.md": js(`
export function mergeIntervals(intervals) {
  const sorted = intervals.map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
`),
    "wrong.md": js(`
export function mergeIntervals(intervals) {
  intervals.sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const iv of intervals) {
    const last = out[out.length - 1];
    if (last && iv[0] < last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push(iv);
  }
  return out;
}
`),
  },
);

const CHUNK_BUGGY = `
export function chunk(array, size) {
  if (size <= 0) throw new RangeError("size must be positive");
  const out = [];
  for (let i = 0; i < array.length - size; i += size) {
    out.push(array.slice(i, i + size));
  }
  return out;
}

export function flatten(chunks) {
  return chunks.reduce((acc, c) => acc.concat(c));
}
`;
task(
  { id: "d07-fix-chunk", split: "dev", category: "code_debugging", kind: "chat", description: "Fix three bugs in array helpers.",
    prompt: `This module, \`solution.mjs\`, has bugs:

${js(CHUNK_BUGGY)}
Intended behaviour:
- \`chunk(array, size)\` splits \`array\` into consecutive chunks of length \`size\`; the last chunk may be shorter. It returns [] for an empty array, and throws a RangeError when \`size\` is not a positive integer (e.g. 0, -1, 1.5).
- \`flatten(chunks)\` concatenates one level of nesting and returns [] for [].

Find and fix every bug. ${CODE_REPLY}`,
    evaluator: { type: "code", solutionFile: "solution.mjs", tests: ["solution.test.mjs"] } },
  {
    "solution.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { chunk, flatten } from "./solution.mjs";

test("chunk", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
  assert.deepEqual(chunk([1], 5), [[1]]);
  assert.deepEqual(chunk([], 3), []);
  assert.deepEqual(chunk([1, 2, 3], 1), [[1], [2], [3]]);
});

test("chunk rejects bad sizes", () => {
  for (const s of [0, -1, 1.5, NaN]) assert.throws(() => chunk([1, 2], s), RangeError, String(s));
});

test("flatten", () => {
  assert.deepEqual(flatten([[1, 2], [3], []]), [1, 2, 3]);
  assert.deepEqual(flatten([]), []);
  assert.deepEqual(flatten(chunk([1, 2, 3, 4, 5], 2)), [1, 2, 3, 4, 5]);
});
`,
    "reference.md": js(`
export function chunk(array, size) {
  if (!Number.isInteger(size) || size <= 0) throw new RangeError("size must be a positive integer");
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

export function flatten(chunks) {
  return chunks.reduce((acc, c) => acc.concat(c), []);
}
`),
    "wrong.md": js(CHUNK_BUGGY.replace("array.length - size", "array.length")),
  },
);

task(
  { id: "d08-review-falsy", split: "dev", category: "code_review", kind: "chat", description: "Locate a falsy-zero bug in a code review.",
    prompt: `Review this function. Exactly one line contains a bug that makes it violate its documented behaviour.

\`\`\`
 1  // Returns the average of the numeric \`score\` fields, ignoring entries
 2  // whose score is null or undefined. Returns 0 when there are no valid scores.
 3  export function averageScore(entries) {
 4    let total = 0;
 5    let count = 0;
 6    for (const e of entries) {
 7      if (!e.score) continue;
 8      total += e.score;
 9      count += 1;
10    }
11    return count === 0 ? 0 : total / count;
12  }
\`\`\`

Explain the bug briefly.` + ANS("<line number>"),
    evaluator: { type: "numeric", expected: 7, tolerance: 0 } },
  { "reference.md": "A score of 0 is skipped because 0 is falsy.\nANSWER: 7\n", "wrong.md": "ANSWER: 11\n" },
);

task(
  { id: "d09-extract-contact", split: "dev", category: "structured_output", kind: "chat", description: "Extract fields into exact JSON.",
    prompt: `Extract the contractor's details from this message:

"Hi team — please add our new contractor to the directory. Her name is Priya Raman, she's 34, and you can reach her at priya.raman@example.org. She'll mostly be working on Kubernetes and Terraform, plus some Go."

Return only a JSON object with exactly these keys: "name" (string), "age" (integer), "email" (string), "skills" (array of strings, in the order mentioned).`,
    evaluator: { type: "json", expected: { name: "Priya Raman", age: 34, email: "priya.raman@example.org", skills: ["Kubernetes", "Terraform", "Go"] }, allowExtraKeys: false } },
  {
    "reference.md": '```json\n{"name": "Priya Raman", "age": 34, "email": "priya.raman@example.org", "skills": ["Kubernetes", "Terraform", "Go"]}\n```\n',
    "wrong.md": '{"name": "Priya Raman", "age": "34", "email": "priya.raman@example.org", "skills": ["Kubernetes", "Terraform", "Go"]}\n',
  },
);

const PKG = { type: "module", private: true, scripts: { test: "node --test" } };
task(
  { id: "d10-agent-stats", split: "dev", category: "tool_orchestration", kind: "agent", description: "Agent implements two functions until tests pass.",
    prompt: "Implement the unfinished functions in src/stats.mjs so that the test suite (test/stats.test.mjs) passes. Use the tools to inspect the files, edit them, and run the tests.",
    evaluator: { type: "agent_tests", tests: ["test/stats.test.mjs"], maxTurns: 12 } },
  {
    "workspace/package.json": PKG,
    "workspace/src/stats.mjs": `
export function mean(xs) {
  if (xs.length === 0) throw new RangeError("empty input");
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

// Middle value of the numbers; average of the two middle values for an even count.
export function median(xs) {
  throw new Error("not implemented");
}

// Most frequent value; ties are broken by the smallest value.
export function mode(xs) {
  throw new Error("not implemented");
}
`,
    "workspace/test/stats.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { mean, median, mode } from "../src/stats.mjs";

test("mean", () => {
  assert.equal(mean([1, 2, 3, 4]), 2.5);
  assert.throws(() => mean([]), RangeError);
});

test("median", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.equal(median([10, 2, 38, 23, 38, 23, 21]), 23);
  assert.throws(() => median([]), RangeError);
});

test("median does not mutate its input", () => {
  const xs = [3, 1, 2];
  median(xs);
  assert.deepEqual(xs, [3, 1, 2]);
});

test("median sorts numerically", () => {
  assert.equal(median([100, 25, 3]), 25);
});

test("mode", () => {
  assert.equal(mode([1, 2, 2, 3]), 2);
  assert.equal(mode([4, 4, 1, 1, 9]), 1);
  assert.equal(mode([5]), 5);
  assert.equal(mode([-1, -1, 2, 2, 2]), 2);
  assert.throws(() => mode([]), RangeError);
});
`,
    "reference/src/stats.mjs": `
export function mean(xs) {
  if (xs.length === 0) throw new RangeError("empty input");
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function median(xs) {
  if (xs.length === 0) throw new RangeError("empty input");
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function mode(xs) {
  if (xs.length === 0) throw new RangeError("empty input");
  const counts = new Map();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best;
  let bestCount = 0;
  for (const [x, c] of counts) if (c > bestCount || (c === bestCount && x < best)) { best = x; bestCount = c; }
  return best;
}
`,
  },
);

task(
  { id: "d11-agent-config", split: "dev", category: "tool_orchestration", kind: "agent", description: "Agent fixes a multi-file config loader.",
    prompt: "The configuration loader in src/ is failing its tests (test/config.test.mjs). Find and fix the bugs in the source files so the whole test suite passes. Use the tools.",
    evaluator: { type: "agent_tests", tests: ["test/config.test.mjs"], maxTurns: 14 } },
  {
    "workspace/package.json": PKG,
    "workspace/src/parse.mjs": `
// Parses KEY=VALUE lines. Blank lines and lines starting with # are ignored.
// Values may contain "=" and may be wrapped in single or double quotes.
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split("\\n")) {
    const [key, value] = line.split("=");
    out[key.trim()] = value.trim();
  }
  return out;
}
`,
    "workspace/src/config.mjs": `
import { parseEnvFile } from "./parse.mjs";

const DEFAULTS = { port: 8080, host: "localhost", debug: false };

// port: integer; debug: true for "true" or "1" (case-insensitive), otherwise false.
export function loadConfig(text) {
  const raw = parseEnvFile(text);
  return {
    port: raw.PORT ?? DEFAULTS.port,
    host: raw.HOST ?? DEFAULTS.host,
    debug: raw.DEBUG ?? DEFAULTS.debug,
  };
}
`,
    "workspace/test/config.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEnvFile } from "../src/parse.mjs";
import { loadConfig } from "../src/config.mjs";

test("parses simple pairs", () => {
  assert.deepEqual(parseEnvFile("A=1\\nB=two"), { A: "1", B: "two" });
});

test("ignores blank lines and comments, handles CRLF", () => {
  assert.deepEqual(parseEnvFile("# comment\\n\\nA=1\\r\\n  \\nB=2\\n"), { A: "1", B: "2" });
});

test("keeps '=' inside values and strips quotes", () => {
  assert.deepEqual(parseEnvFile('URL=postgres://u:p@h/db?x=1\\nNAME="Routy App"\\nQ=\\'single\\''), {
    URL: "postgres://u:p@h/db?x=1",
    NAME: "Routy App",
    Q: "single",
  });
});

test("loadConfig applies types and defaults", () => {
  assert.deepEqual(loadConfig(""), { port: 8080, host: "localhost", debug: false });
  assert.deepEqual(loadConfig("PORT=3000\\nHOST=0.0.0.0\\nDEBUG=TRUE"), { port: 3000, host: "0.0.0.0", debug: true });
  assert.deepEqual(loadConfig("DEBUG=1"), { port: 8080, host: "localhost", debug: true });
  assert.deepEqual(loadConfig("DEBUG=false\\nPORT=81"), { port: 81, host: "localhost", debug: false });
});
`,
    "reference/src/parse.mjs": `
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of text.split(/\\r?\\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i === -1) continue;
    let value = line.slice(i + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    out[line.slice(0, i).trim()] = value;
  }
  return out;
}
`,
    "reference/src/config.mjs": `
import { parseEnvFile } from "./parse.mjs";

const DEFAULTS = { port: 8080, host: "localhost", debug: false };

export function loadConfig(text) {
  const raw = parseEnvFile(text);
  return {
    port: raw.PORT !== undefined ? Number.parseInt(raw.PORT, 10) : DEFAULTS.port,
    host: raw.HOST ?? DEFAULTS.host,
    debug: raw.DEBUG !== undefined ? ["true", "1"].includes(raw.DEBUG.toLowerCase()) : DEFAULTS.debug,
  };
}
`,
  },
);

// ---- seeded generators for long-context tasks
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];

{
  const r = rng(20261206);
  const services = ["billing", "billing-api", "auth", "search", "checkout", "notifications"];
  const levels = ["INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR"];
  const msgs = ["request completed", "cache miss", "retrying upstream call", "connection reset by peer", "invoice rendered", "token refreshed", "queue depth high", "payment declined", "timeout contacting ledger", "user not found"];
  const lines = [];
  let count = 0;
  let t = Date.UTC(2026, 2, 14, 8, 0, 0);
  for (let i = 0; i < 700; i++) {
    t += Math.floor(r() * 9000);
    const level = pick(r, levels), service = pick(r, services);
    if (level === "ERROR" && service === "billing") count++;
    lines.push(`${new Date(t).toISOString()} level=${level} service=${service} req=${Math.floor(r() * 1e8).toString(16)} msg="${pick(r, msgs)}" duration_ms=${Math.floor(r() * 2500)}`);
  }
  task(
    { id: "d12-long-logs", split: "dev", category: "long_context", kind: "chat", description: "Count matching lines in a ~700-line log.",
      promptFile: "prompt.md", evaluator: { type: "numeric", expected: count, tolerance: 0 } },
    {
      "logs.txt": lines.join("\n") + "\n",
      "prompt.md": "Below is an application log.\n\n<log>\n{{file:logs.txt}}</log>\n\nHow many lines have `level=ERROR` AND `service=billing` exactly? (Lines for `service=billing-api` do not count.)" + ANS("<integer>") + "\n",
      "reference.md": `ANSWER: ${count}\n`,
      "wrong.md": `ANSWER: ${count + 3}\n`,
    },
  );
}

// ---------------------------------------------------------------- HOLDOUT
task(
  { id: "h01-capital", split: "holdout", category: "simple_qa", kind: "chat", description: "Capital city recall.",
    prompt: "What is the capital city of Canada?" + ANS("<city>"),
    evaluator: { type: "answer", match: "normalized", expected: "Ottawa" } },
  { "reference.md": "ANSWER: Ottawa\n", "wrong.md": "ANSWER: Toronto\n" },
);

task(
  { id: "h02-knights-knaves", split: "holdout", category: "general_reasoning", kind: "chat", description: "Knights-and-knaves logic.",
    prompt: "On an island, knights always tell the truth and knaves always lie. You meet three inhabitants, A, B and C.\n- A says: \"B is a knave.\"\n- B says: \"C is a knave.\"\n- C says: \"A and B are both knaves.\"\n\nDetermine what each of A, B and C is." + ANS("<A's type>, <B's type>, <C's type>   (each 'knight' or 'knave')"),
    evaluator: { type: "answer", match: "normalized", expected: "knave, knight, knave" } },
  { "reference.md": "If A were a knight, C would be a knight making a false claim.\nANSWER: knave, knight, knave\n", "wrong.md": "ANSWER: knight, knave, knight\n" },
);

task(
  { id: "h03-train-arrival", split: "holdout", category: "mathematics", kind: "chat", description: "Time arithmetic.",
    prompt: "A train departs at 09:40 and travels 285 km at an average speed of 76 km/h without stopping. At what time does it arrive (24-hour clock)?" + ANS("<HH:MM>"),
    evaluator: { type: "answer", match: "regex", expected: "^13:25\\b" } },
  { "reference.md": "285/76 = 3.75 h = 3 h 45 min.\nANSWER: 13:25\n", "wrong.md": "ANSWER: 13:15\n" },
);

{
  const isPrime = (n) => { if (n < 2) return false; for (let d = 2; d * d <= n; d++) if (n % d === 0) return false; return true; };
  let s = 0;
  for (let p = 2; p < 100; p++) if (isPrime(p) && isPrime(p + 2)) s += p;
  task(
    { id: "h04-twin-prime-sum", split: "holdout", category: "mathematics", kind: "chat", description: "Number theory enumeration.",
      prompt: "Find the sum of all primes p less than 100 such that p + 2 is also prime." + ANS("<integer>"),
      evaluator: { type: "numeric", expected: s, tolerance: 0 } },
    { "reference.md": `3+5+11+17+29+41+59+71\nANSWER: ${s}\n`, "wrong.md": "ANSWER: 160\n" },
  );
}

task(
  { id: "h05-roman", split: "holdout", category: "code_generation", kind: "chat", description: "Integer to Roman numerals with validation.",
    prompt: `Write the JavaScript ES module \`solution.mjs\` (Node 24, no dependencies) exporting \`toRoman(n)\`.

- Converts an integer from 1 to 3999 to its standard Roman numeral (subtractive notation, e.g. 4 → "IV", 1994 → "MCMXCIV").
- Throws a RangeError for anything else (0, negatives, 4000+, non-integers, non-numbers).

${CODE_REPLY}`,
    evaluator: { type: "code", solutionFile: "solution.mjs", tests: ["solution.test.mjs"] } },
  {
    "solution.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { toRoman } from "./solution.mjs";

test("converts", () => {
  const cases = { 1: "I", 3: "III", 4: "IV", 9: "IX", 14: "XIV", 40: "XL", 58: "LVIII", 90: "XC", 400: "CD", 444: "CDXLIV", 1994: "MCMXCIV", 2026: "MMXXVI", 3999: "MMMCMXCIX" };
  for (const [n, r] of Object.entries(cases)) assert.equal(toRoman(Number(n)), r, n);
});

test("rejects out-of-range and non-integers", () => {
  for (const bad of [0, -1, 4000, 2.5, NaN, "12", null]) assert.throws(() => toRoman(bad), RangeError, String(bad));
});
`,
    "reference.md": js(`
const TABLE = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
export function toRoman(n) {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 3999) throw new RangeError("out of range");
  let out = "";
  for (const [v, s] of TABLE) while (n >= v) { out += s; n -= v; }
  return out;
}
`),
    "wrong.md": js(`
const TABLE = [[1000, "M"], [500, "D"], [100, "C"], [50, "L"], [10, "X"], [5, "V"], [1, "I"]];
export function toRoman(n) {
  if (n < 1 || n > 3999) throw new RangeError("out of range");
  let out = "";
  for (const [v, s] of TABLE) while (n >= v) { out += s; n -= v; }
  return out;
}
`),
  },
);

task(
  { id: "h06-lru-cache", split: "holdout", category: "code_generation", kind: "chat", description: "LRU cache with recency semantics.",
    prompt: `Write the JavaScript ES module \`solution.mjs\` (Node 24, no dependencies) exporting \`createLRU(capacity)\`.

It returns an object with:
- \`get(key)\`: the value, or undefined if absent. A successful get makes the key most recently used.
- \`set(key, value)\`: inserts or updates the key and makes it most recently used. If this makes the size exceed \`capacity\`, evict the least recently used key.
- \`size()\`: the number of stored keys.

\`createLRU\` throws a RangeError unless \`capacity\` is a positive integer. Keys may be any value (compare with SameValueZero, like Map).

${CODE_REPLY}`,
    evaluator: { type: "code", solutionFile: "solution.mjs", tests: ["solution.test.mjs"] } },
  {
    "solution.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLRU } from "./solution.mjs";

test("evicts least recently used", () => {
  const c = createLRU(2);
  c.set("a", 1);
  c.set("b", 2);
  assert.equal(c.get("a"), 1); // a is now most recent
  c.set("c", 3); // evicts b
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("c"), 3);
  assert.equal(c.size(), 2);
});

test("updating refreshes recency without growing", () => {
  const c = createLRU(2);
  c.set("a", 1);
  c.set("b", 2);
  c.set("a", 10); // a most recent
  c.set("c", 3); // evicts b
  assert.equal(c.get("a"), 10);
  assert.equal(c.get("b"), undefined);
  assert.equal(c.size(), 2);
});

test("missing gets do not change state; non-string keys work", () => {
  const c = createLRU(1);
  const k = { id: 1 };
  c.set(k, "obj");
  assert.equal(c.get("nope"), undefined);
  assert.equal(c.get(k), "obj");
  c.set(0, "zero");
  assert.equal(c.get(k), undefined);
  assert.equal(c.get(-0), "zero");
  assert.equal(c.size(), 1);
});

test("stored undefined values still count", () => {
  const c = createLRU(2);
  c.set("u", undefined);
  assert.equal(c.size(), 1);
});

test("validates capacity", () => {
  for (const bad of [0, -1, 1.5, "2", undefined]) assert.throws(() => createLRU(bad), RangeError, String(bad));
});
`,
    "reference.md": js(`
export function createLRU(capacity) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity must be a positive integer");
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const v = map.get(key);
      map.delete(key);
      map.set(key, v);
      return v;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      if (map.size > capacity) map.delete(map.keys().next().value);
    },
    size: () => map.size,
  };
}
`),
    "wrong.md": js(`
export function createLRU(capacity) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("bad");
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set(key, value) {
      map.set(key, value);
      if (map.size > capacity) map.delete(map.keys().next().value);
    },
    size: () => map.size,
  };
}
`),
  },
);

const BSEARCH_BUGGY = `
// Returns the index of \`target\` in the ascending array \`sorted\`, or -1.
export function binarySearch(sorted, target) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sorted[mid] === target) return mid;
    if (sorted[mid] < target) lo = mid;
    else hi = mid - 1;
  }
  return -1;
}

// Returns the index of the first element >= target (sorted.length if there is none).
export function lowerBound(sorted, target) {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
`;
task(
  { id: "h07-fix-binary-search", split: "holdout", category: "code_debugging", kind: "chat", description: "Fix binary search bounds bugs.",
    prompt: `This module, \`solution.mjs\`, has bugs. Some inputs make it loop forever and others give wrong results.

${js(BSEARCH_BUGGY)}
Fix every bug while keeping the documented behaviour (O(log n)). ${CODE_REPLY}`,
    evaluator: { type: "code", solutionFile: "solution.mjs", tests: ["solution.test.mjs"] } },
  {
    "solution.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { binarySearch, lowerBound } from "./solution.mjs";

const xs = [1, 3, 5, 7, 9, 11];

test("binarySearch finds every element and rejects missing ones", () => {
  xs.forEach((x, i) => assert.equal(binarySearch(xs, x), i));
  for (const m of [0, 2, 4, 12]) assert.equal(binarySearch(xs, m), -1);
  assert.equal(binarySearch([], 1), -1);
  assert.equal(binarySearch([4], 4), 0);
});

test("lowerBound", () => {
  assert.equal(lowerBound(xs, 0), 0);
  assert.equal(lowerBound(xs, 1), 0);
  assert.equal(lowerBound(xs, 4), 2);
  assert.equal(lowerBound(xs, 11), 5);
  assert.equal(lowerBound(xs, 12), 6);
  assert.equal(lowerBound([], 3), 0);
  assert.equal(lowerBound([2, 2, 2], 2), 0);
});
`,
    "reference.md": js(`
export function binarySearch(sorted, target) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sorted[mid] === target) return mid;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return -1;
}

export function lowerBound(sorted, target) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
`),
    "wrong.md": js(BSEARCH_BUGGY.replace("lo = mid;", "lo = mid + 1;")),
  },
);

task(
  { id: "h08-review-pagination", split: "holdout", category: "code_review", kind: "chat", description: "Locate an off-by-one in a code review.",
    prompt: `Review this function. Exactly one line contains a bug that makes it violate its documented behaviour.

\`\`\`
 1  // Returns page number \`page\` (1-based) of \`items\`, \`pageSize\` items per page.
 2  // Pages past the end are empty arrays.
 3  export function getPage(items, page, pageSize) {
 4    if (!Number.isInteger(page) || page < 1) throw new RangeError("page");
 5    if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError("pageSize");
 6    const start = page * pageSize;
 7    const end = start + pageSize;
 8    return items.slice(start, end);
 9  }
\`\`\`

Explain the bug briefly.` + ANS("<line number>"),
    evaluator: { type: "numeric", expected: 6, tolerance: 0 } },
  { "reference.md": "Pages are 1-based, so start should be (page - 1) * pageSize.\nANSWER: 6\n", "wrong.md": "ANSWER: 7\n" },
);

task(
  { id: "h09-invoice-json", split: "holdout", category: "structured_output", kind: "chat", description: "Normalise an invoice into typed JSON.",
    prompt: `Convert this invoice into JSON:

\`\`\`
INVOICE   No. INV-2026-0412
Issued: 3 April 2026
Bill to: Northwind Traders

Item               Qty   Unit price
Widget A            10       €45.00
Service hours        6       €95.00
Shipping             1      €214.50

Total due: €1,234.50
\`\`\`

Return only a JSON object with exactly these keys: "invoice_number" (string), "issue_date" (string, ISO 8601 YYYY-MM-DD), "currency" (ISO 4217 code), "total" (number), "line_item_count" (integer).`,
    evaluator: { type: "json", expected: { invoice_number: "INV-2026-0412", issue_date: "2026-04-03", currency: "EUR", total: 1234.5, line_item_count: 3 }, allowExtraKeys: false } },
  {
    "reference.md": '{"invoice_number": "INV-2026-0412", "issue_date": "2026-04-03", "currency": "EUR", "total": 1234.50, "line_item_count": 3}\n',
    "wrong.md": '{"invoice_number": "INV-2026-0412", "issue_date": "2026-03-04", "currency": "EUR", "total": 1234.5, "line_item_count": 3}\n',
  },
);

task(
  { id: "h10-agent-slugify", split: "holdout", category: "tool_orchestration", kind: "agent", description: "Agent completes a slugify function to spec.",
    prompt: "src/slugify.mjs is incomplete. Make the test suite (test/slugify.test.mjs) pass by improving it. Use the tools to read the tests, edit the code and run the tests.",
    evaluator: { type: "agent_tests", tests: ["test/slugify.test.mjs"], maxTurns: 12 } },
  {
    "workspace/package.json": PKG,
    "workspace/src/slugify.mjs": `
// Converts text to a URL slug.
export function slugify(input, options = {}) {
  return input.toLowerCase().replace(/ /g, "-");
}
`,
    "workspace/test/slugify.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.mjs";

test("basic", () => {
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("Already-slug"), "already-slug");
  assert.equal(slugify(""), "");
});

test("whitespace, punctuation and separators collapse to single hyphens", () => {
  assert.equal(slugify("  Trim  me  "), "trim-me");
  assert.equal(slugify("a--b__c"), "a-b-c");
  assert.equal(slugify("Version 2.0 Release!"), "version-2-0-release");
  assert.equal(slugify("What's new?"), "whats-new");
});

test("accents are removed", () => {
  assert.equal(slugify("Crème Brûlée"), "creme-brulee");
  assert.equal(slugify("Ångström Zürich"), "angstrom-zurich");
});

test("maxLength cuts at a word boundary", () => {
  assert.equal(slugify("The quick brown fox", { maxLength: 12 }), "the-quick");
  assert.equal(slugify("The quick brown fox", { maxLength: 9 }), "the-quick");
  assert.equal(slugify("The quick brown fox", { maxLength: 100 }), "the-quick-brown-fox");
  assert.equal(slugify("Supercalifragilistic", { maxLength: 5 }), "super");
});
`,
    "reference/src/slugify.mjs": `
export function slugify(input, options = {}) {
  let s = input
    .normalize("NFKD")
    .replace(/[\\u0300-\\u036f]/g, "")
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
`,
  },
);

task(
  { id: "h11-agent-csv", split: "holdout", category: "tool_orchestration", kind: "agent", description: "Agent implements an RFC-4180-style CSV parser.",
    prompt: "The CSV parser in src/csv.mjs is too naive and its tests (test/csv.test.mjs) fail. Fix it so the whole test suite passes. Use the tools.",
    evaluator: { type: "agent_tests", tests: ["test/csv.test.mjs"], maxTurns: 14 } },
  {
    "workspace/package.json": PKG,
    "workspace/src/csv.mjs": `
// Parses CSV text into an array of rows (arrays of strings).
// Supports quoted fields ("..."), commas and newlines inside quotes, "" as an
// escaped quote, LF or CRLF line endings. A trailing newline does not add a row.
export function parseCSV(text) {
  return text.split("\\n").map((line) => line.split(","));
}

// Uses the first row as headers and returns one object per remaining row.
export function toObjects(rows) {
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}
`,
    "workspace/test/csv.test.mjs": `
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCSV, toObjects } from "../src/csv.mjs";

test("simple rows, trailing newline", () => {
  assert.deepEqual(parseCSV("a,b,c\\n1,2,3\\n"), [["a", "b", "c"], ["1", "2", "3"]]);
});

test("CRLF line endings", () => {
  assert.deepEqual(parseCSV("a,b\\r\\n1,2\\r\\n"), [["a", "b"], ["1", "2"]]);
});

test("quoted fields with commas, escaped quotes and newlines", () => {
  const text = 'name,quote\\n"Smith, J.","He said ""hi"""\\n"multi\\nline",x';
  assert.deepEqual(parseCSV(text), [["name", "quote"], ["Smith, J.", 'He said "hi"'], ["multi\\nline", "x"]]);
});

test("empty fields", () => {
  assert.deepEqual(parseCSV("a,,c\\n,,"), [["a", "", "c"], ["", "", ""]]);
  assert.deepEqual(parseCSV(""), []);
});

test("toObjects", () => {
  assert.deepEqual(toObjects(parseCSV('id,name\\n1,"Doe, Jane"\\n2,Bob\\n')), [{ id: "1", name: "Doe, Jane" }, { id: "2", name: "Bob" }]);
});
`,
    "reference/src/csv.mjs": `
export function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const endField = () => { row.push(field); field = ""; };
  const endRow = () => { endField(); rows.push(row); row = []; };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') { inQuotes = true; i++; continue; }
    if (ch === ",") { endField(); i++; continue; }
    if (ch === "\\r" && text[i + 1] === "\\n") { endRow(); i += 2; continue; }
    if (ch === "\\n") { endRow(); i++; continue; }
    field += ch; i++;
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
}

export function toObjects(rows) {
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}
`,
  },
);

{
  const r = rng(424242);
  const first = ["Ava", "Liam", "Noah", "Mia", "Zara", "Omar", "Ines", "Kenji", "Lena", "Ravi", "Sofia", "Tomas", "Yuki", "Aisha", "Marco", "Nadia", "Pavel", "Chen", "Elif", "Diego"];
  const last = ["Okafor", "Lindqvist", "Patel", "Moreau", "Kowalski", "Nakamura", "Haddad", "Silva", "Novak", "Reyes", "Fischer", "Ahmed", "Rossi", "Kim", "Murphy"];
  const depts = ["R&D", "R&D", "R&D Labs", "Sales", "Support", "Finance", "Marketing"];
  const rows = [];
  let total = 0;
  for (let i = 0; i < 1300; i++) {
    const dept = pick(r, depts);
    const year = 2012 + Math.floor(r() * 14);
    const month = 1 + Math.floor(r() * 12), day = 1 + Math.floor(r() * 28);
    const salary = 42000 + Math.floor(r() * 140) * 500;
    if (dept === "R&D" && year >= 2020) total += salary;
    rows.push(`E${String(10000 + i)} | ${pick(r, first)} ${pick(r, last)} | ${dept} | ${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")} | ${salary}`);
  }
  task(
    { id: "h12-long-employees", split: "holdout", category: "long_context", kind: "chat", description: "Filter and sum over a 1300-row table.",
      promptFile: "prompt.md", evaluator: { type: "numeric", expected: total, tolerance: 0 } },
    {
      "employees.txt": "ID | Name | Department | Hire date | Annual salary (USD)\n" + rows.join("\n") + "\n",
      "prompt.md": "Below is an employee table.\n\n<table>\n{{file:employees.txt}}</table>\n\nWhat is the total annual salary of all employees whose department is exactly `R&D` (not `R&D Labs`) and whose hire date is on or after 2020-01-01?" + ANS("<integer>") + "\n",
      "reference.md": `ANSWER: ${total}\n`,
      "wrong.md": `ANSWER: ${total + 500}\n`,
    },
  );
}

writeFileSync(join(ROOT, "manifest.json"), JSON.stringify({
  version: "v1",
  description: "Routy Phase 2 routing benchmark: 24 deterministic tasks, stratified dev (12) / holdout (12) split. Do not tune on holdout.",
  tasks: ids,
}, null, 2) + "\n");
console.log(`wrote ${ids.length} tasks`);
