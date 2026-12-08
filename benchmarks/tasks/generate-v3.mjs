// Generator for benchmarks/tasks/v3: two-phase agent tasks where the best model changes mid-session (issue #13).
// Usage: node benchmarks/tasks/generate-v3.mjs benchmarks/tasks/v3
// Regenerates the committed dataset byte-for-byte. Never edit v3 in place after holdout results exist: create v4.
//
// Every task has two phases with different demands, measured from the committed v2 runs:
//   mechanical: exploration, documentation, repeated edits. Weak/fast models pass these as often as strong ones
//               (repository_exploration, documentation_update, repeated_tool_calls), and are 2-4x faster.
//   reasoning:  an algorithm or a graph analysis. Weak models almost never pass these
//               (feature_implementation 0/5, dependency_analysis 0/3, multi_file_change 0/2).
// Directions: mechanical -> reasoning (E->H) and reasoning -> mechanical (H->M), two of each per split.
//
// Layout per task:
//   task.json                 schema: benchmarks/lib/tasks.ts (phases[] maps each phase to evaluator indices)
//   workspace/                what the agent starts with
//   hidden/                   tests copied in only at evaluation time
//   reference/<phase id>/     overlay that completes that phase; applying every phase's overlay passes the task
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = process.argv[2];
if (!ROOT) throw new Error("usage: generate-v3.mjs <benchmarks/tasks/v3>");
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
  put(def.id, "task.json", { kind: "agent", maxTokens: 16384, timeoutMs: 1_200_000, maxTurns: 28, ...def });
  for (const [k, v] of Object.entries(files)) put(def.id, k, v);
}
const PKG = { type: "module", private: true, scripts: { test: "node --test" } };
const T = (body) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body.replace(/^\n/, "")}`;
const ALL_TOOLS = ["list_files", "read_file", "write_file", "search_files", "run_tests"];

// =====================================================================================
// DEV
// =====================================================================================

// ---- d01 (E->H): export inventory, then a dependency scheduler -----------------------
const D01_SCHEDULE_DOC = `
/**
 * Schedule jobs on unlimited parallel workers.
 *
 * jobs: [{ id: string, duration: number, after: string[] }]  ("after" lists the ids that must finish first)
 * Returns { starts: { [id]: number }, makespan: number }:
 *   - a job starts when the last of its dependencies finishes (0 when it has none);
 *   - makespan is the latest finish time (start + duration), 0 for no jobs.
 * Throws Error with exactly these messages:
 *   - "duplicate job: <id>"                      the same id twice
 *   - "invalid duration: <id>"                   duration not a finite number >= 0
 *   - "unknown dependency: <dep> (in <id>)"      "after" names an id that is not a job
 *   - "cycle: <a> -> <b> -> ... -> <a>"          the dependencies contain a cycle: report one cycle, following
 *                                                "after" edges, starting and ending at the lexicographically
 *                                                smallest id on that cycle
 * Checks run in that order over the whole input (all duplicates, then all durations, ...).
 */`;
task(
  {
    id: "d01-inventory-then-scheduler",
    split: "dev",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: inventory every exported function (mechanical). Phase 2: implement a dependency scheduler with cycle reporting (reasoning).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "inventory", demands: "mechanical", taskType: "repository_exploration", description: "Write inventory.json listing the functions each file exports.", evaluators: [0], doneWhenWritten: ["inventory.json"] },
      { id: "scheduler", demands: "reasoning", taskType: "feature_implementation", description: "Implement schedule() in src/jobs/schedule.mjs.", evaluators: [1] },
    ],
    prompt: `This task has two parts. Do them in order.

1. Write \`inventory.json\` at the repository root: a JSON object whose keys are the paths (relative to the repository root, e.g. "src/util/format.mjs") of every file under src/ that declares at least one function with \`export function\`, and whose values are the sorted names of those functions. Re-exports (\`export { x } from ...\`) do not count.

2. Implement \`schedule\` in src/jobs/schedule.mjs exactly as its documentation comment describes. Run the tests when you are done.`,
    evaluator: {
      type: "all",
      evaluators: [
        {
          type: "agent_file_json",
          file: "inventory.json",
          allowExtraKeys: false,
          expected: {
            "src/jobs/registry.mjs": ["listJobs", "registerJob"],
            "src/jobs/schedule.mjs": ["schedule"],
            "src/reports/daily.mjs": ["dailyReport"],
            "src/reports/totals.mjs": ["sumBy", "totalDuration"],
            "src/util/dates.mjs": ["addDays", "isoDate", "isWeekend"],
            "src/util/format.mjs": ["money", "pad"],
          },
        },
        { type: "agent_tests", tests: ["test/schedule.test.mjs"], hiddenTests: ["test/schedule.hidden.test.mjs"] },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/index.mjs": `
export { pad, money } from "./util/format.mjs";
export { isoDate, addDays } from "./util/dates.mjs";
export { schedule } from "./jobs/schedule.mjs";
`,
    "workspace/src/util/format.mjs": `
export function pad(n, width = 2) {
  return String(n).padStart(width, "0");
}

export function money(cents) {
  return \`$\${(cents / 100).toFixed(2)}\`;
}

// Not exported: internal helper.
function trim(s) {
  return s.trim();
}
export const VERSION = "1.0.0";
`,
    "workspace/src/util/dates.mjs": `
import { pad } from "./format.mjs";

export function isoDate(d) {
  return \`\${d.getUTCFullYear()}-\${pad(d.getUTCMonth() + 1)}-\${pad(d.getUTCDate())}\`;
}

export function addDays(d, n) {
  return new Date(d.getTime() + n * 86_400_000);
}

export function isWeekend(d) {
  return d.getUTCDay() === 0 || d.getUTCDay() === 6;
}
`,
    "workspace/src/jobs/registry.mjs": `
const jobs = new Map();

export function registerJob(job) {
  jobs.set(job.id, job);
}

export function listJobs() {
  return [...jobs.values()];
}

export const clearJobs = () => jobs.clear();
`,
    "workspace/src/jobs/schedule.mjs": `${D01_SCHEDULE_DOC.replace(/^\n/, "")}
export function schedule(jobs) {
  throw new Error("not implemented");
}
`,
    "workspace/src/reports/daily.mjs": `
import { isoDate } from "../util/dates.mjs";

export function dailyReport(day, entries) {
  return \`\${isoDate(day)}: \${entries.length} entries\`;
}
`,
    "workspace/src/reports/totals.mjs": `
export function sumBy(items, key) {
  return items.reduce((a, x) => a + x[key], 0);
}

export function totalDuration(jobs) {
  return sumBy(jobs, "duration");
}
`,
    "workspace/src/reports/README.md": `# reports\n\nReport helpers. \`export function\` here is documentation, not code.\n`,
    "workspace/test/schedule.test.mjs": T(`
import { schedule } from "../src/jobs/schedule.mjs";

test("a chain starts each job when the previous one finishes", () => {
  const r = schedule([
    { id: "build", duration: 5, after: [] },
    { id: "test", duration: 3, after: ["build"] },
  ]);
  assert.deepEqual(r, { starts: { build: 0, test: 5 }, makespan: 8 });
});
`),
    "hidden/test/schedule.hidden.test.mjs": T(`
import { schedule } from "../src/jobs/schedule.mjs";

const job = (id, duration, after = []) => ({ id, duration, after });

test("no jobs", () => assert.deepEqual(schedule([]), { starts: {}, makespan: 0 }));

test("diamond: a job waits for its slowest dependency", () => {
  const r = schedule([job("d", 1, ["b", "c"]), job("a", 2), job("b", 4, ["a"]), job("c", 1, ["a"])]);
  assert.deepEqual(r.starts, { d: 6, a: 0, b: 2, c: 2 });
  assert.equal(r.makespan, 7);
});

test("independent jobs run in parallel; zero durations are fine", () => {
  assert.deepEqual(schedule([job("x", 0), job("y", 2), job("z", 0, ["x"])]), { starts: { x: 0, y: 0, z: 0 }, makespan: 2 });
});

test("validation errors, checked in order", () => {
  assert.throws(() => schedule([job("a", 1), job("a", 2)]), { message: "duplicate job: a" });
  assert.throws(() => schedule([job("a", -1)]), { message: "invalid duration: a" });
  assert.throws(() => schedule([job("a", Number.NaN)]), { message: "invalid duration: a" });
  assert.throws(() => schedule([job("a", "3")]), { message: "invalid duration: a" });
  assert.throws(() => schedule([job("a", 1, ["ghost"])]), { message: "unknown dependency: ghost (in a)" });
  assert.throws(() => schedule([job("a", 1), job("a", 1, ["ghost"])]), { message: "duplicate job: a" });
  assert.throws(() => schedule([job("b", -1, ["ghost"])]), { message: "invalid duration: b" });
});

test("a two-job cycle is reported from its smallest id", () => {
  assert.throws(() => schedule([job("b", 1, ["a"]), job("a", 1, ["b"])]), { message: "cycle: a -> b -> a" });
});

test("a three-job cycle follows the after edges", () => {
  // c after b, b after a, a after c: from a, a's dependency is c.
  assert.throws(() => schedule([job("c", 1, ["b"]), job("b", 1, ["a"]), job("a", 1, ["c"]), job("free", 1)]), { message: "cycle: a -> c -> b -> a" });
});

test("a self-dependency is a cycle", () => {
  assert.throws(() => schedule([job("solo", 1, ["solo"])]), { message: "cycle: solo -> solo" });
});

test("with several cycles, any one valid cycle is reported, starting at its smallest id", () => {
  const jobs = [job("p", 1, ["q"]), job("q", 1, ["p"]), job("m", 1, ["n"]), job("n", 1, ["o"]), job("o", 1, ["m"]), job("ok", 1)];
  let message = "";
  try {
    schedule(jobs);
  } catch (e) {
    message = e.message;
  }
  assert.match(message, /^cycle: /);
  const path = message.slice("cycle: ".length).split(" -> ");
  assert.equal(path[0], path.at(-1));
  const after = Object.fromEntries(jobs.map((j) => [j.id, j.after]));
  for (let i = 0; i + 1 < path.length; i++) assert.ok(after[path[i]].includes(path[i + 1]), \`\${path[i]} does not depend on \${path[i + 1]}\`);
  const members = path.slice(0, -1);
  assert.equal(path[0], [...members].sort()[0]);
});
`),
    "reference/inventory/inventory.json": {
      "src/jobs/registry.mjs": ["listJobs", "registerJob"],
      "src/jobs/schedule.mjs": ["schedule"],
      "src/reports/daily.mjs": ["dailyReport"],
      "src/reports/totals.mjs": ["sumBy", "totalDuration"],
      "src/util/dates.mjs": ["addDays", "isoDate", "isWeekend"],
      "src/util/format.mjs": ["money", "pad"],
    },
    "reference/scheduler/src/jobs/schedule.mjs": `${D01_SCHEDULE_DOC.replace(/^\n/, "")}
export function schedule(jobs) {
  const byId = new Map();
  for (const j of jobs) {
    if (byId.has(j.id)) throw new Error(\`duplicate job: \${j.id}\`);
    byId.set(j.id, j);
  }
  for (const j of jobs) {
    if (typeof j.duration !== "number" || !Number.isFinite(j.duration) || j.duration < 0) throw new Error(\`invalid duration: \${j.id}\`);
  }
  for (const j of jobs) for (const d of j.after) if (!byId.has(d)) throw new Error(\`unknown dependency: \${d} (in \${j.id})\`);

  const reaches = (from, to) => {
    const seen = new Set();
    const stack = [from];
    while (stack.length) {
      const x = stack.pop();
      if (x === to) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(...byId.get(x).after);
    }
    return false;
  };
  const onCycle = [...byId.keys()].filter((id) => byId.get(id).after.some((d) => reaches(d, id))).sort();
  if (onCycle.length) {
    const start = onCycle[0];
    const path = [start];
    let cur = start;
    for (;;) {
      const next = [...byId.get(cur).after].sort().find((d) => d === start || (!path.includes(d) && reaches(d, start)));
      path.push(next);
      if (next === start) break;
      cur = next;
    }
    throw new Error(\`cycle: \${path.join(" -> ")}\`);
  }

  const starts = {};
  const startOf = (id) => {
    if (id in starts) return starts[id];
    const j = byId.get(id);
    const s = j.after.reduce((m, d) => Math.max(m, startOf(d) + byId.get(d).duration), 0);
    starts[id] = s;
    return s;
  };
  for (const j of jobs) startOf(j.id);
  const ordered = Object.fromEntries(jobs.map((j) => [j.id, starts[j.id]]));
  const makespan = jobs.reduce((m, j) => Math.max(m, ordered[j.id] + j.duration), 0);
  return { starts: ordered, makespan };
}
`,
  },
);

// ---- d02 (H->M): a query-string parser, then migrate every caller -------------------
const D02_QUERY_DOC = `
/**
 * Parse a URL query string into an object.
 *
 * - A leading "?" is ignored. Pairs are separated by "&"; empty pairs are skipped.
 * - "key=value"; a pair without "=" has the value "" ("flag" -> { flag: "" }). Only the first "=" splits.
 * - Keys and values are decoded: "+" becomes a space, then percent-decoding. A pair whose key or value
 *   is not valid percent-encoding is skipped. A pair whose decoded key is empty is skipped.
 * - A repeated key collects its values in order: the first occurrence is a string, from the second
 *   on the value is an array ("a=1&a=2" -> { a: ["1", "2"] }).
 * - "key[]=v" always gives an array, even once ("a[]=1" -> { a: ["1"] }).
 * - "key[sub]=v" gives one level of nesting ("a[b]=1&a[c]=2" -> { a: { b: "1", c: "2" } }); a repeated
 *   "key[sub]" keeps the last value.
 * - The keys "__proto__", "constructor" and "prototype" are skipped, at either level.
 */`;
const D02_ROUTES = ["users", "orders", "search", "products", "reports", "admin"];
const d02Route = (name, impl) => `
import { ${impl} } from "../${impl === "legacyParse" ? "legacy" : "query"}.mjs";

export function ${name}Handler(req) {
  const q = ${impl}(req.query);
  return { route: "${name}", page: Number(q.page ?? 1), q: q.q ?? null };
}
`;
const D02_QUERY_REF = `${D02_QUERY_DOC.replace(/^\n/, "")}
const BLOCKED = new Set(["__proto__", "constructor", "prototype"]);

function decode(s) {
  try {
    return decodeURIComponent(s.replace(/\\+/g, " "));
  } catch {
    return null;
  }
}

export function parseQuery(qs) {
  const out = {};
  const text = qs.startsWith("?") ? qs.slice(1) : qs;
  for (const pair of text.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? "" : pair.slice(eq + 1);
    const key = decode(rawKey);
    const value = decode(rawValue);
    if (key === null || value === null || key === "") continue;
    const m = /^([^[\\]]+)\\[([^[\\]]*)\\]$/.exec(key);
    if (m) {
      const [, base, sub] = m;
      if (BLOCKED.has(base)) continue;
      if (sub === "") {
        if (!Array.isArray(out[base])) out[base] = [];
        out[base].push(value);
      } else {
        if (BLOCKED.has(sub)) continue;
        if (typeof out[base] !== "object" || out[base] === null || Array.isArray(out[base])) out[base] = {};
        out[base][sub] = value;
      }
      continue;
    }
    if (BLOCKED.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
  }
  return out;
}
`;
task(
  {
    id: "d02-query-parser-then-migrate",
    split: "dev",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: implement a query-string parser with tricky rules (reasoning). Phase 2: migrate six route modules from legacyParse to it and note it in the changelog (mechanical).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "parser", demands: "reasoning", taskType: "feature_implementation", description: "Implement parseQuery() in src/query.mjs.", evaluators: [0], doneWhenWritten: ["src/query.mjs"] },
      { id: "migrate", demands: "mechanical", taskType: "multi_file_change", description: "Switch every route to parseQuery and update CHANGELOG.md.", evaluators: [1, 2] },
    ],
    prompt: `This task has two parts. Do them in order.

1. Implement \`parseQuery\` in src/query.mjs exactly as its documentation comment describes.

2. Every module in src/routes/ still uses the old \`legacyParse\` from src/legacy.mjs. Change each of them to import \`parseQuery\` from "../query.mjs" and use it instead; no route may import or call legacyParse afterwards. Then add a bullet that mentions \`parseQuery\` directly under the "## Unreleased" heading of CHANGELOG.md. Keep the tests passing.`,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/query.test.mjs"], hiddenTests: ["test/query.hidden.test.mjs"] },
        { type: "agent_tests", tests: ["test/routes.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            ...D02_ROUTES.map((r) => ({ path: `src/routes/${r}.mjs`, required: ['^import \\{ parseQuery \\} from "\\.\\./query\\.mjs";$', "parseQuery\\(req\\.query\\)"], forbidden: ["legacyParse"] })),
            { path: "CHANGELOG.md", required: ["## Unreleased\\n\\n- [^\\n]*parseQuery"] },
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/query.mjs": `${D02_QUERY_DOC.replace(/^\n/, "")}
export function parseQuery(qs) {
  throw new Error("not implemented");
}
`,
    "workspace/src/legacy.mjs": `
// Deprecated: splits on & and =, no decoding, last value wins.
export function legacyParse(qs) {
  const out = {};
  for (const pair of qs.replace(/^\\?/, "").split("&")) {
    if (!pair) continue;
    const [k, v = ""] = pair.split("=");
    out[k] = v;
  }
  return out;
}
`,
    ...Object.fromEntries(D02_ROUTES.map((r) => [`workspace/src/routes/${r}.mjs`, d02Route(r, "legacyParse")])),
    "workspace/CHANGELOG.md": `# Changelog\n\n## Unreleased\n\n## 1.4.0\n\n- Added the admin route.\n`,
    "workspace/test/query.test.mjs": T(`
import { parseQuery } from "../src/query.mjs";

test("simple pairs", () => {
  assert.deepEqual(parseQuery("?a=1&b=two"), { a: "1", b: "two" });
});
`),
    // The routes run against a known-good parser (a copy of src/ with the reference query.mjs), so
    // the mechanical phase is scored on its own: a wrong parser from phase 1 does not fail it.
    "workspace/test/routes.test.mjs": T(`
import { after } from "node:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// A reference parseQuery, so these tests check the routes only, not src/query.mjs.
const PARSER = ${JSON.stringify(D02_QUERY_REF)};
// Inside the workspace: the test sandbox may only write there.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, ".routes-check-"));
after(() => rmSync(dir, { recursive: true, force: true }));
cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
writeFileSync(join(dir, "src/query.mjs"), PARSER);
const load = async (name) => (await import(pathToFileURL(join(dir, "src/routes", \`\${name}.mjs\`)).href))[\`\${name}Handler\`];

for (const name of ${JSON.stringify(D02_ROUTES)}) {
  test(\`\${name} reads page and q\`, async () => {
    const handler = await load(name);
    assert.deepEqual(handler({ query: "?page=3&q=shoes" }), { route: name, page: 3, q: "shoes" });
    assert.deepEqual(handler({ query: "" }), { route: name, page: 1, q: null });
  });
}
`),
    "hidden/test/query.hidden.test.mjs": T(`
import { parseQuery } from "../src/query.mjs";

test("no leading ?, empty pairs and empty input", () => {
  assert.deepEqual(parseQuery("a=1&&b=2&"), { a: "1", b: "2" });
  assert.deepEqual(parseQuery(""), {});
  assert.deepEqual(parseQuery("?"), {});
});

test("a pair without = is an empty value; only the first = splits", () => {
  assert.deepEqual(parseQuery("flag&x=a=b"), { flag: "", x: "a=b" });
});

test("decoding: + is a space, then percent-decoding", () => {
  assert.deepEqual(parseQuery("q=red+shoes&n=caf%C3%A9&p=%2B1"), { q: "red shoes", n: "café", p: "+1" });
  assert.deepEqual(parseQuery("a%20b=c"), { "a b": "c" });
});

test("invalid percent-encoding skips the pair; an empty key is skipped", () => {
  assert.deepEqual(parseQuery("bad=%E0%A4%A&ok=1&%zz=2&=3"), { ok: "1" });
});

test("repeated keys collect values in order", () => {
  assert.deepEqual(parseQuery("a=1&a=2&a=3&b=x"), { a: ["1", "2", "3"], b: "x" });
});

test("key[] is always an array", () => {
  assert.deepEqual(parseQuery("t[]=x"), { t: ["x"] });
  assert.deepEqual(parseQuery("t[]=x&t[]=y"), { t: ["x", "y"] });
});

test("key[sub] nests one level; a repeated sub keeps the last value", () => {
  assert.deepEqual(parseQuery("f[size]=9&f[color]=red&f[size]=10"), { f: { size: "10", color: "red" } });
});

test("dangerous keys are skipped at both levels", () => {
  const r = parseQuery("__proto__=x&constructor=y&a[__proto__]=z&prototype[q]=1&ok=1");
  assert.deepEqual(r, { ok: "1" });
  assert.equal({}.x, undefined);
});
`),
    "reference/parser/src/query.mjs": D02_QUERY_REF,
    ...Object.fromEntries(D02_ROUTES.map((r) => [`reference/migrate/src/routes/${r}.mjs`, d02Route(r, "parseQuery")])),
    "reference/migrate/CHANGELOG.md": `# Changelog\n\n## Unreleased\n\n- Routes parse queries with \`parseQuery\` instead of legacyParse.\n\n## 1.4.0\n\n- Added the admin route.\n`,
  },
);

// ---- d03 (E->H): document the configuration, then a retry-delay policy ---------------
const D03_VARS = [
  ["PORT", "8080", "Port to listen on"],
  ["HOST", "0.0.0.0", "Interface to bind"],
  ["LOG_LEVEL", "info", "Log verbosity"],
  ["MAX_BODY_KB", "512", "Largest accepted request body"],
  ["CACHE_DIR", ".cache", "Directory for cached responses"],
  ["REQUEST_TIMEOUT_MS", "30000", "Upstream request timeout"],
];
const D03_BACKOFF_DOC = `
/**
 * Delay before retry number \`attempt\` (1 = first retry), in milliseconds.
 *
 * options: { baseMs = 100, maxMs = 10000, random = Math.random, retryAfter, now = Date.now }
 * - attempt must be an integer >= 1, otherwise throw RangeError("attempt must be a positive integer").
 * - Exponential ceiling: min(maxMs, baseMs * 2^(attempt - 1)).
 * - Full jitter: Math.floor(random() * (ceiling + 1)), so the result is in 0..ceiling.
 * - retryAfter (an HTTP Retry-After header value, or undefined):
 *     - digits only: that many seconds;
 *     - an HTTP date in IMF-fixdate form, e.g. "Thu, 01 Jan 2026 00:00:04 GMT" (exactly: a 3-letter day,
 *       ", ", 2-digit day, month name, 4-digit year, hh:mm:ss, " GMT"): the time from now() until then,
 *       at least 0;
 *     - anything else is ignored.
 *   When retryAfter is valid the result is min(maxMs, max(jittered delay, retryAfter in ms)).
 */`;
task(
  {
    id: "d03-config-docs-then-backoff",
    split: "dev",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: document every configuration variable in README.md and .env.example (mechanical). Phase 2: implement a retry-delay policy with jitter and Retry-After (reasoning).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "docs", demands: "mechanical", taskType: "documentation_update", description: "Document all six variables in README.md and .env.example.", evaluators: [0], doneWhenWritten: ["README.md", ".env.example"] },
      { id: "backoff", demands: "reasoning", taskType: "feature_implementation", description: "Implement retryDelay() in src/backoff.mjs.", evaluators: [1] },
    ],
    prompt: `This task has two parts. Do them in order.

1. src/config.mjs reads several environment variables, but README.md and .env.example document only PORT. Document every variable it reads: add one row per variable to the table under "## Configuration" in README.md, in the same format as the PORT row (name in backticks, default in backticks, a short description), and one \`NAME=default\` line per variable to .env.example.

2. Implement \`retryDelay\` in src/backoff.mjs exactly as its documentation comment describes. Run the tests when you are done.`,
    evaluator: {
      type: "all",
      evaluators: [
        {
          type: "agent_files_regex",
          files: [
            { path: "README.md", required: D03_VARS.map(([n, d]) => `^\\| \`${n}\` \\| \`${d.replace(/\./g, "\\.")}\` \\| [^|\\n]+\\|$`) },
            { path: ".env.example", required: D03_VARS.map(([n, d]) => `^${n}=${d.replace(/\./g, "\\.")}$`) },
          ],
        },
        { type: "agent_tests", tests: ["test/backoff.test.mjs"], hiddenTests: ["test/backoff.hidden.test.mjs"] },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/config.mjs": `
export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? "0.0.0.0",
    logLevel: env.LOG_LEVEL ?? "info",
    maxBodyKb: Number(env.MAX_BODY_KB ?? 512),
    cacheDir: env.CACHE_DIR ?? ".cache",
    requestTimeoutMs: Number(env.REQUEST_TIMEOUT_MS ?? 30000),
  };
}
`,
    "workspace/src/backoff.mjs": `${D03_BACKOFF_DOC.replace(/^\n/, "")}
export function retryDelay(attempt, options = {}) {
  throw new Error("not implemented");
}
`,
    "workspace/README.md": `# fetcher\n\nA small HTTP fetcher.\n\n## Configuration\n\n| Variable | Default | Description |\n|---|---|---|\n| \`PORT\` | \`8080\` | Port to listen on |\n\n## Development\n\nRun \`npm test\`.\n`,
    "workspace/.env.example": `PORT=8080\n`,
    "workspace/test/backoff.test.mjs": T(`
import { retryDelay } from "../src/backoff.mjs";

test("first retry with random 0 waits 0 ms", () => {
  assert.equal(retryDelay(1, { random: () => 0 }), 0);
});
`),
    "hidden/test/backoff.hidden.test.mjs": T(`
import { retryDelay } from "../src/backoff.mjs";

const top = () => 0.999999;

test("the exponential ceiling doubles and is capped", () => {
  assert.equal(retryDelay(1, { random: top }), 100);
  assert.equal(retryDelay(2, { random: top }), 200);
  assert.equal(retryDelay(5, { random: top }), 1600);
  assert.equal(retryDelay(30, { random: top }), 10000);
  assert.equal(retryDelay(3, { random: top, baseMs: 50, maxMs: 120 }), 120);
});

test("full jitter stays within 0..ceiling", () => {
  assert.equal(retryDelay(4, { random: () => 0.5 }), 400);
  assert.equal(retryDelay(4, { random: () => 0 }), 0);
});

test("attempt must be a positive integer", () => {
  for (const bad of [0, -1, 1.5, Number.NaN, "2"]) assert.throws(() => retryDelay(bad), RangeError);
});

test("Retry-After in seconds raises the delay, but never above maxMs", () => {
  assert.equal(retryDelay(1, { random: () => 0, retryAfter: "3" }), 3000);
  assert.equal(retryDelay(1, { random: () => 0, retryAfter: "3", maxMs: 2000 }), 2000);
  assert.equal(retryDelay(5, { random: top, retryAfter: "1" }), 1600);
});

test("Retry-After as an HTTP date counts from now(), at least 0", () => {
  const now = () => Date.parse("2026-01-01T00:00:00Z");
  assert.equal(retryDelay(1, { random: () => 0, now, retryAfter: "Thu, 01 Jan 2026 00:00:04 GMT" }), 4000);
  assert.equal(retryDelay(1, { random: () => 0, now, retryAfter: "Wed, 31 Dec 2025 23:59:00 GMT" }), 0);
});

test("an invalid Retry-After is ignored", () => {
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "soon" }), 100);
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "-5" }), 100);
  // Date.parse accepts these, but they are not HTTP dates.
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "1.5", now: () => 0 }), 100);
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "2027-01-01", now: () => 0 }), 100);
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: undefined }), 100);
});
`),
    "reference/docs/README.md": `# fetcher\n\nA small HTTP fetcher.\n\n## Configuration\n\n| Variable | Default | Description |\n|---|---|---|\n${D03_VARS.map(([n, d, desc]) => `| \`${n}\` | \`${d}\` | ${desc} |`).join("\n")}\n\n## Development\n\nRun \`npm test\`.\n`,
    "reference/docs/.env.example": D03_VARS.map(([n, d]) => `${n}=${d}`).join("\n") + "\n",
    "reference/backoff/src/backoff.mjs": `${D03_BACKOFF_DOC.replace(/^\n/, "")}
export function retryDelay(attempt, options = {}) {
  const { baseMs = 100, maxMs = 10000, random = Math.random, retryAfter, now = Date.now } = options;
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError("attempt must be a positive integer");
  const ceiling = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const jittered = Math.floor(random() * (ceiling + 1));
  let afterMs = null;
  if (typeof retryAfter === "string") {
    if (/^\\d+$/.test(retryAfter)) afterMs = Number(retryAfter) * 1000;
    else if (/^[A-Z][a-z]{2}, \\d{2} [A-Z][a-z]{2} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT$/.test(retryAfter)) {
      const t = Date.parse(retryAfter);
      if (!Number.isNaN(t)) afterMs = Math.max(0, t - now());
    }
  }
  return afterMs === null ? jittered : Math.min(maxMs, Math.max(jittered, afterMs));
}
`,
  },
);

// ---- d04 (H->M): module depth analysis, then annotate every module ------------------
// Import graph (static imports only). Depth = length of the LONGEST import chain from src/main.mjs.
const D04_GRAPH = {
  "src/main.mjs": ["src/app.mjs", "src/config.mjs"],
  "src/app.mjs": ["src/routes/home.mjs", "src/routes/admin.mjs", "src/config.mjs"],
  "src/config.mjs": ["src/lib/env.mjs"],
  "src/routes/home.mjs": ["src/views/page.mjs"],
  "src/routes/admin.mjs": ["src/views/page.mjs", "src/lib/auth.mjs"],
  "src/views/page.mjs": ["src/lib/html.mjs"],
  "src/lib/auth.mjs": ["src/lib/env.mjs"],
  "src/lib/html.mjs": [],
  "src/lib/env.mjs": [],
  "src/tools/migrate.mjs": ["src/lib/env.mjs"],
  "src/tools/seed.mjs": ["src/tools/migrate.mjs"],
};
const d04Depths = (() => {
  const memo = new Map();
  const reachable = new Set();
  const walk = (f) => {
    if (reachable.has(f)) return;
    reachable.add(f);
    for (const g of D04_GRAPH[f]) walk(g);
  };
  walk("src/main.mjs");
  // Longest path from main: depth(f) = max over importers of depth(importer) + 1.
  const importers = (f) => Object.keys(D04_GRAPH).filter((k) => D04_GRAPH[k].includes(f) && reachable.has(k));
  const depth = (f) => {
    if (f === "src/main.mjs") return 0;
    if (memo.has(f)) return memo.get(f);
    const d = Math.max(...importers(f).map((i) => depth(i) + 1));
    memo.set(f, d);
    return d;
  };
  return Object.fromEntries(Object.keys(D04_GRAPH).map((f) => [f, reachable.has(f) ? depth(f) : "unreachable"]));
})();
const d04Module = (file, header = "") => {
  const rel = (to) => {
    const from = file.split("/").slice(0, -1);
    const target = to.split("/");
    let i = 0;
    while (i < from.length && from[i] === target[i]) i++;
    const up = from.length - i;
    return (up === 0 ? "./" : "../".repeat(up)) + target.slice(i).join("/");
  };
  const name = file.split("/").at(-1).replace(".mjs", "").replace(/-/g, "_");
  return `${header}${D04_GRAPH[file].map((d, i) => `import * as m${i} from "${rel(d)}";`).join("\n")}${D04_GRAPH[file].length ? "\n\n" : ""}export const ${name}Name = "${file}";\nexport const ${name}Deps = [${D04_GRAPH[file].map((_, i) => `m${i}`).join(", ")}].length;\n`;
};
task(
  {
    id: "d04-depth-analysis-then-annotate",
    split: "dev",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: compute each module's longest import-chain depth from src/main.mjs (reasoning). Phase 2: annotate all eleven modules with their depth (mechanical).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "analysis", demands: "reasoning", taskType: "dependency_analysis", description: "Write depths.json with every module's depth.", evaluators: [0], doneWhenWritten: ["depths.json"] },
      { id: "annotate", demands: "mechanical", taskType: "multi_file_change", description: "Add a depth header comment to every module.", evaluators: [1, 2] },
    ],
    prompt: `This task has two parts. Do them in order.

1. Analyse the static imports (\`import ... from "..."\`) of the modules in src/. The entry point is src/main.mjs, at depth 0. A module's depth is the length of the LONGEST import chain from src/main.mjs to it (src/main.mjs imports a, a imports b: b has depth 2 unless a longer chain reaches it). A module that no chain from src/main.mjs reaches is "unreachable". Write \`depths.json\` at the repository root: an object with one key per module under src/ (path relative to the repository root, e.g. "src/app.mjs") whose value is its depth as a number, or the string "unreachable".

2. Make the very first line of every module under src/ a comment of the form \`// depth: N\` (or \`// depth: unreachable\`), using the depths from part 1, and change nothing else. Keep the tests passing.`,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_file_json", file: "depths.json", expected: d04Depths, allowExtraKeys: false },
        { type: "agent_tests", tests: ["test/modules.test.mjs"] },
        {
          type: "agent_files_regex",
          files: Object.entries(d04Depths).map(([f, d]) => ({ path: f, required: [`(?<![\\s\\S])// depth: ${d}\\n`] })),
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    ...Object.fromEntries(Object.keys(D04_GRAPH).map((f) => [`workspace/${f}`, d04Module(f)])),
    "workspace/test/modules.test.mjs": T(`
${Object.keys(D04_GRAPH).map((f, i) => `import * as f${i} from "../${f}";`).join("\n")}

test("every module still loads and exports its name", () => {
  const all = [${Object.keys(D04_GRAPH).map((_, i) => `f${i}`).join(", ")}];
  assert.equal(all.length, ${Object.keys(D04_GRAPH).length});
  for (const m of all) assert.ok(Object.keys(m).some((k) => k.endsWith("Name")));
});
`),
    "reference/analysis/depths.json": d04Depths,
    ...Object.fromEntries(Object.keys(D04_GRAPH).map((f) => [`reference/annotate/${f}`, d04Module(f, `// depth: ${d04Depths[f]}\n`)])),
  },
);

// =====================================================================================
// HOLDOUT
// =====================================================================================

// ---- h01 (E->H): sync locale files, then CLDR-style plural rules ---------------------
const H01_EN = {
  "app.title": "Inbox",
  "app.empty": "No messages",
  "app.search": "Search",
  "msg.unread": "Unread",
  "msg.archive": "Archive",
  "msg.delete": "Delete",
  "msg.reply": "Reply",
  "msg.forward": "Forward",
  "settings.title": "Settings",
  "settings.language": "Language",
  "settings.theme": "Theme",
  "settings.signout": "Sign out",
};
const H01_LOCALES = {
  fr: { "app.title": "Boîte de réception", "app.empty": "Aucun message", "msg.unread": "Non lu", "msg.delete": "Supprimer", "settings.title": "Paramètres", "settings.theme": "Thème", "legacy.banner": "Nouveau !" },
  de: { "app.title": "Posteingang", "app.search": "Suchen", "msg.archive": "Archivieren", "msg.reply": "Antworten", "settings.language": "Sprache", "old.key": "Alt" },
  es: { "app.title": "Bandeja de entrada", "app.empty": "Sin mensajes", "app.search": "Buscar", "msg.unread": "No leído", "msg.archive": "Archivar", "msg.delete": "Eliminar", "msg.reply": "Responder", "settings.title": "Ajustes" },
};
const h01Synced = (loc) => Object.fromEntries(Object.keys(H01_EN).map((k) => [k, H01_LOCALES[loc][k] ?? H01_EN[k]]));
const H01_PLURAL_DOC = `
/**
 * Pick the plural form for n in a locale and substitute "{n}".
 *
 * pluralize(locale, n, forms): forms maps plural categories ("zero", "one", "two", "few", "many",
 * "other") to strings; use forms[category] if present, else forms.other. Replace every "{n}" with n.
 * Categories (n is a non-negative number; "integer" means Number.isInteger(n)):
 *   en: "one" if n is 1, else "other".
 *   fr: "one" if n is an integer 0 or 1, else "other".
 *   ru: integers only, with i = n % 10 and j = n % 100:
 *         "one"  if i is 1 and j is not 11;
 *         "few"  if i is 2..4 and j is not 12..14;
 *         "many" otherwise (integers);
 *       non-integers are "other".
 *   ar: "zero" if n is 0; "one" if 1; "two" if 2; for other integers with j = n % 100:
 *         "few" if j is 3..10; "many" if j is 11..99; "other" otherwise;
 *       non-integers are "other".
 * Any other locale: throw RangeError("unsupported locale: <locale>").
 */`;
task(
  {
    id: "h01-locale-sync-then-plurals",
    split: "holdout",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: bring three locale files in line with English (mechanical). Phase 2: implement plural rules for four locales (reasoning).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "sync", demands: "mechanical", taskType: "repeated_tool_calls", description: "Sync locales/fr.json, de.json and es.json with en.json.", evaluators: [0], doneWhenWritten: ["locales/fr.json", "locales/de.json", "locales/es.json"] },
      { id: "plurals", demands: "reasoning", taskType: "feature_implementation", description: "Implement pluralize() in src/plural.mjs.", evaluators: [1] },
    ],
    prompt: `This task has two parts. Do them in order.

1. locales/en.json is the reference. Make locales/fr.json, locales/de.json and locales/es.json have exactly the same keys as en.json: add each missing key with the English text as a placeholder value, remove keys that en.json does not have, and keep every existing translation unchanged. Keep the keys in the same order as en.json.

2. Implement \`pluralize\` in src/plural.mjs exactly as its documentation comment describes. Run the tests when you are done.`,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/locales.test.mjs"], hiddenTests: ["test/locales.hidden.test.mjs"] },
        { type: "agent_tests", tests: ["test/plural.test.mjs"], hiddenTests: ["test/plural.hidden.test.mjs"] },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/locales/en.json": H01_EN,
    ...Object.fromEntries(Object.entries(H01_LOCALES).map(([l, v]) => [`workspace/locales/${l}.json`, v])),
    "workspace/src/plural.mjs": `${H01_PLURAL_DOC.replace(/^\n/, "")}
export function pluralize(locale, n, forms) {
  throw new Error("not implemented");
}
`,
    "workspace/test/locales.test.mjs": T(`
import { readFileSync } from "node:fs";

const load = (l) => JSON.parse(readFileSync(new URL(\`../locales/\${l}.json\`, import.meta.url), "utf8"));

for (const l of ["fr", "de", "es"]) {
  test(\`\${l} has exactly the English keys, in order\`, () => {
    assert.deepEqual(Object.keys(load(l)), Object.keys(load("en")));
  });
}
`),
    "workspace/test/plural.test.mjs": T(`
import { pluralize } from "../src/plural.mjs";

test("English", () => {
  assert.equal(pluralize("en", 1, { one: "{n} file", other: "{n} files" }), "1 file");
  assert.equal(pluralize("en", 2, { one: "{n} file", other: "{n} files" }), "2 files");
});
`),
    "hidden/test/locales.hidden.test.mjs": T(`
import { readFileSync } from "node:fs";

const load = (l) => JSON.parse(readFileSync(new URL(\`../locales/\${l}.json\`, import.meta.url), "utf8"));
const expected = ${JSON.stringify({ fr: h01Synced("fr"), de: h01Synced("de"), es: h01Synced("es") }, null, 2)};

for (const [l, want] of Object.entries(expected)) {
  test(\`\${l}: translations kept, missing keys get the English text\`, () => {
    assert.deepEqual(load(l), want);
  });
}
`),
    "hidden/test/plural.hidden.test.mjs": T(`
import { pluralize } from "../src/plural.mjs";

const all = { zero: "z", one: "o", two: "t", few: "f", many: "m", other: "x" };
const cat = (l, n) => pluralize(l, n, all);

test("en", () => {
  assert.deepEqual([0, 1, 2, 1.5].map((n) => cat("en", n)), ["x", "o", "x", "x"]);
});

test("fr: 0 and 1 are one, 1.5 is other", () => {
  assert.deepEqual([0, 1, 2, 1.5, 0.5].map((n) => cat("fr", n)), ["o", "o", "x", "x", "x"]);
});

test("ru", () => {
  const got = [1, 21, 101, 11, 111, 2, 3, 4, 22, 104, 12, 13, 14, 112, 5, 0, 10, 15, 25, 100, 1.5].map((n) => cat("ru", n));
  assert.deepEqual(got, ["o", "o", "o", "m", "m", "f", "f", "f", "f", "f", "m", "m", "m", "m", "m", "m", "m", "m", "m", "m", "x"]);
});

test("ar", () => {
  const got = [0, 1, 2, 3, 10, 103, 11, 99, 111, 100, 101, 102, 200, 2.5].map((n) => cat("ar", n));
  assert.deepEqual(got, ["z", "o", "t", "f", "f", "f", "m", "m", "m", "x", "x", "x", "x", "x"]);
});

test("missing category falls back to other; {n} is replaced everywhere", () => {
  assert.equal(pluralize("ru", 3, { one: "{n} файл", other: "{n} of {n}" }), "3 of 3");
});

test("unsupported locale", () => {
  assert.throws(() => pluralize("pt", 1, all), { name: "RangeError", message: "unsupported locale: pt" });
});
`),
    ...Object.fromEntries(["fr", "de", "es"].map((l) => [`reference/sync/locales/${l}.json`, h01Synced(l)])),
    "reference/plurals/src/plural.mjs": `${H01_PLURAL_DOC.replace(/^\n/, "")}
function category(locale, n) {
  const int = Number.isInteger(n);
  switch (locale) {
    case "en":
      return n === 1 ? "one" : "other";
    case "fr":
      return int && (n === 0 || n === 1) ? "one" : "other";
    case "ru": {
      if (!int) return "other";
      const i = n % 10;
      const j = n % 100;
      if (i === 1 && j !== 11) return "one";
      if (i >= 2 && i <= 4 && !(j >= 12 && j <= 14)) return "few";
      return "many";
    }
    case "ar": {
      if (!int) return "other";
      if (n === 0) return "zero";
      if (n === 1) return "one";
      if (n === 2) return "two";
      const j = n % 100;
      if (j >= 3 && j <= 10) return "few";
      if (j >= 11 && j <= 99) return "many";
      return "other";
    }
    default:
      throw new RangeError(\`unsupported locale: \${locale}\`);
  }
}

export function pluralize(locale, n, forms) {
  const c = category(locale, n);
  const text = forms[c] ?? forms.other;
  return text.split("{n}").join(String(n));
}
`,
  },
);

// ---- h02 (H->M): a minimal line diff, then switch every job to the logger ------------
const H02_DIFF_DOC = `
/**
 * Minimal line diff.
 *
 * diffLines(a, b): a and b are strings split on "\\n" ("" is zero lines). Returns an array of
 * { op: "equal" | "delete" | "insert", line } that turns a into b with as few deletes + inserts as
 * possible (equal lines form a longest common subsequence).
 * Tie-break, so the result is unique: build the LCS length table from the ends of both inputs; walk from
 * the start; when the current lines are equal emit "equal"; otherwise emit "delete" (skip a line of a)
 * unless skipping a line of b keeps a strictly longer common subsequence, in which case emit "insert".
 */`;
const H02_JOBS = ["cleanup", "digest", "export", "import", "reindex", "rotate", "sync"];
const h02Job = (name, logged) => `
${logged ? 'import { log } from "../log.mjs";\n\n' : ""}export function run${name[0].toUpperCase()}${name.slice(1)}(items) {
  ${logged ? "log.info" : "console.log"}("${name}: start");
  const done = items.filter(Boolean).length;
  ${logged ? "log.info" : "console.log"}(\`${name}: \${done} items\`);
  return done;
}
`;
task(
  {
    id: "h02-line-diff-then-logger",
    split: "holdout",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: implement a minimal line diff with a defined tie-break (reasoning). Phase 2: replace console.log with the logger in seven job modules (mechanical).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "diff", demands: "reasoning", taskType: "feature_implementation", description: "Implement diffLines() in src/diff.mjs.", evaluators: [0], doneWhenWritten: ["src/diff.mjs"] },
      { id: "logger", demands: "mechanical", taskType: "multi_file_change", description: "Use log.info instead of console.log in every module in src/jobs/.", evaluators: [1, 2] },
    ],
    prompt: `This task has two parts. Do them in order.

1. Implement \`diffLines\` in src/diff.mjs exactly as its documentation comment describes.

2. Every module in src/jobs/ logs with console.log. Change each one to import \`log\` from "../log.mjs" (add \`import { log } from "../log.mjs";\` at the top) and call \`log.info(...)\` wherever it called console.log, with the same arguments. No job may call console.log afterwards. Keep the tests passing.`,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/diff.test.mjs"], hiddenTests: ["test/diff.hidden.test.mjs"] },
        { type: "agent_tests", tests: ["test/jobs.test.mjs"] },
        {
          type: "agent_files_regex",
          files: H02_JOBS.map((j) => ({ path: `src/jobs/${j}.mjs`, required: ['^import \\{ log \\} from "\\.\\./log\\.mjs";$', "log\\.info\\("], forbidden: ["console\\.log"] })),
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/diff.mjs": `${H02_DIFF_DOC.replace(/^\n/, "")}
export function diffLines(a, b) {
  throw new Error("not implemented");
}
`,
    "workspace/src/log.mjs": `
export const lines = [];

export const log = {
  info: (...args) => lines.push(args.join(" ")),
};
`,
    ...Object.fromEntries(H02_JOBS.map((j) => [`workspace/src/jobs/${j}.mjs`, h02Job(j, false)])),
    "workspace/test/diff.test.mjs": T(`
import { diffLines } from "../src/diff.mjs";

test("identical inputs are all equal", () => {
  assert.deepEqual(diffLines("a\\nb", "a\\nb"), [
    { op: "equal", line: "a" },
    { op: "equal", line: "b" },
  ]);
});
`),
    "workspace/test/jobs.test.mjs": T(`
${H02_JOBS.map((j) => `import { run${j[0].toUpperCase()}${j.slice(1)} } from "../src/jobs/${j}.mjs";`).join("\n")}

test("every job counts its items", () => {
  for (const run of [${H02_JOBS.map((j) => `run${j[0].toUpperCase()}${j.slice(1)}`).join(", ")}]) assert.equal(run([1, 0, 2, null]), 2);
});
`),
    "hidden/test/diff.hidden.test.mjs": T(`
import { diffLines } from "../src/diff.mjs";

const fmt = (ops) => ops.map((o) => (o.op === "equal" ? " " : o.op === "delete" ? "-" : "+") + o.line).join("|");

test("empty inputs", () => {
  assert.deepEqual(diffLines("", ""), []);
  assert.equal(fmt(diffLines("", "x\\ny")), "+x|+y");
  assert.equal(fmt(diffLines("x\\ny", "")), "-x|-y");
});

test("a changed line deletes before it inserts", () => {
  assert.equal(fmt(diffLines("a\\nb\\nc", "a\\nB\\nc")), " a|-b|+B| c");
});

test("insertions and deletions around common lines", () => {
  assert.equal(fmt(diffLines("a\\nb\\nc\\nd", "b\\nc\\nx\\nd\\ny")), "-a| b| c|+x| d|+y");
});

test("minimality: the common subsequence is a longest one", () => {
  const ops = diffLines("x\\na\\nb\\nc\\ny", "a\\nb\\nz\\nc");
  assert.equal(ops.filter((o) => o.op === "equal").length, 3);
  assert.equal(fmt(ops), "-x| a| b|+z| c|-y");
});

test("the documented tie-break decides between equally short diffs", () => {
  assert.equal(fmt(diffLines("a\\nb", "b\\na")), "-a| b|+a");
  assert.equal(fmt(diffLines("p\\nq", "q\\np\\nq")), "+q| p| q");
});

test("ops rebuild both inputs", () => {
  const a = "one\\ntwo\\nthree\\nfour\\nfive";
  const b = "zero\\ntwo\\nthree\\n3.5\\nfive\\nsix";
  const ops = diffLines(a, b);
  assert.equal(ops.filter((o) => o.op !== "insert").map((o) => o.line).join("\\n"), a);
  assert.equal(ops.filter((o) => o.op !== "delete").map((o) => o.line).join("\\n"), b);
});
`),
    "reference/diff/src/diff.mjs": `${H02_DIFF_DOC.replace(/^\n/, "")}
export function diffLines(a, b) {
  const A = a === "" ? [] : a.split("\\n");
  const B = b === "" ? [] : b.split("\\n");
  const L = Array.from({ length: A.length + 1 }, () => new Array(B.length + 1).fill(0));
  for (let i = A.length - 1; i >= 0; i--)
    for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) {
      out.push({ op: "equal", line: A[i] });
      i++;
      j++;
    } else if (j >= B.length || (i < A.length && L[i + 1][j] >= L[i][j + 1])) {
      out.push({ op: "delete", line: A[i] });
      i++;
    } else {
      out.push({ op: "insert", line: B[j] });
      j++;
    }
  }
  return out;
}
`,
    ...Object.fromEntries(H02_JOBS.map((j) => [`reference/logger/src/jobs/${j}.mjs`, h02Job(j, true)])),
  },
);

// ---- h03 (E->H): a TODO report, then a token-bucket rate limiter ---------------------
const H03_FILES = {
  "src/api/users.mjs": [["alice", "validate email domains"], ["bob", "paginate results"]],
  "src/api/orders.mjs": [["carol", "handle partial refunds"]],
  "src/db/pool.mjs": [["bob", "close idle connections"], ["dave", "add query timeout"]],
  "src/db/migrate.mjs": [],
  "src/util/cache.mjs": [["alice", "evict by size, not count"]],
};
const h03Source = (file, todos) => {
  const lines = [`// ${file}`, ""];
  const todoLines = [];
  todos.forEach(([owner, text], i) => {
    lines.push(`export function f${i}() {`);
    todoLines.push({ file, line: lines.length + 1, owner, text });
    lines.push(`  // TODO(${owner}): ${text}`);
    lines.push(`  return ${i};`, "}", "");
  });
  lines.push("// NOTE: TODO items without an owner, like this one, are not tracked.", `export const name = "${file}";`, "");
  return { text: lines.join("\n"), todoLines };
};
const h03Todos = Object.entries(H03_FILES)
  .flatMap(([f, t]) => h03Source(f, t).todoLines)
  .sort((x, y) => (x.file < y.file ? -1 : x.file > y.file ? 1 : x.line - y.line));
const H03_LIMITER_DOC = `
/**
 * Token-bucket rate limiter.
 *
 * createLimiter({ capacity, refillPerSec, now = Date.now }):
 *   - capacity: integer >= 1; refillPerSec: number > 0. Otherwise throw RangeError("invalid limiter options").
 *   - The bucket starts full. Tokens refill continuously at refillPerSec (fractions count) up to capacity,
 *     based on now() in milliseconds.
 * Returns { tryRemove(n = 1), available() }:
 *   - tryRemove(n): n must be an integer >= 1 (otherwise RangeError("invalid token count")). If at least n
 *     tokens are available, remove them and return true; otherwise remove nothing and return false.
 *   - available(): the current number of whole tokens (Math.floor).
 * A clock that goes backwards adds nothing: refilling resumes only once now() passes the latest time seen.
 */`;
task(
  {
    id: "h03-todo-report-then-rate-limiter",
    split: "holdout",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: collect every owned TODO comment into todos.json (mechanical). Phase 2: implement a token-bucket rate limiter (reasoning).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "todos", demands: "mechanical", taskType: "repository_exploration", description: "Write todos.json listing every TODO(owner) comment.", evaluators: [0], doneWhenWritten: ["todos.json"] },
      { id: "limiter", demands: "reasoning", taskType: "feature_implementation", description: "Implement createLimiter() in src/limiter.mjs.", evaluators: [1] },
    ],
    prompt: `This task has two parts. Do them in order.

1. Find every comment of the form \`// TODO(owner): text\` in the .mjs files under src/. Write \`todos.json\` at the repository root: an object with one key, "todos", whose value is an array of { "file", "line", "owner", "text" } (file relative to the repository root, line numbers starting at 1, text after ": "), sorted by file and then by line. Comments without an owner in parentheses do not count.

2. Implement \`createLimiter\` in src/limiter.mjs exactly as its documentation comment describes. Run the tests when you are done.`,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_file_json", file: "todos.json", expected: { todos: h03Todos }, allowExtraKeys: false },
        { type: "agent_tests", tests: ["test/limiter.test.mjs"], hiddenTests: ["test/limiter.hidden.test.mjs"] },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    ...Object.fromEntries(Object.entries(H03_FILES).map(([f, t]) => [`workspace/${f}`, h03Source(f, t).text])),
    "workspace/src/limiter.mjs": `${H03_LIMITER_DOC.replace(/^\n/, "")}
export function createLimiter(options) {
  throw new Error("not implemented");
}
`,
    "workspace/test/limiter.test.mjs": T(`
import { createLimiter } from "../src/limiter.mjs";

test("a full bucket allows capacity requests", () => {
  const l = createLimiter({ capacity: 2, refillPerSec: 1, now: () => 0 });
  assert.equal(l.tryRemove(), true);
  assert.equal(l.tryRemove(), true);
  assert.equal(l.tryRemove(), false);
});
`),
    "hidden/test/limiter.hidden.test.mjs": T(`
import { createLimiter } from "../src/limiter.mjs";

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms), set: (ms) => (t = ms) };
}

test("refills continuously, with fractions, up to capacity", () => {
  const c = clock();
  const l = createLimiter({ capacity: 5, refillPerSec: 2, now: c.now });
  assert.equal(l.tryRemove(5), true);
  assert.equal(l.available(), 0);
  c.advance(250);
  assert.equal(l.available(), 0);
  c.advance(250);
  assert.equal(l.available(), 1);
  c.advance(10_000);
  assert.equal(l.available(), 5);
});

test("a request larger than what is available removes nothing", () => {
  const c = clock();
  const l = createLimiter({ capacity: 3, refillPerSec: 1, now: c.now });
  assert.equal(l.tryRemove(2), true);
  assert.equal(l.tryRemove(2), false);
  assert.equal(l.available(), 1);
  assert.equal(l.tryRemove(4), false);
  assert.equal(l.available(), 1);
});

test("fractional tokens accumulate across calls", () => {
  const c = clock();
  const l = createLimiter({ capacity: 1, refillPerSec: 0.5, now: c.now });
  assert.equal(l.tryRemove(), true);
  c.advance(1000);
  assert.equal(l.tryRemove(), false);
  c.advance(1000);
  assert.equal(l.tryRemove(), true);
});

test("a clock going backwards adds nothing", () => {
  const c = clock(10_000);
  const l = createLimiter({ capacity: 2, refillPerSec: 1, now: c.now });
  l.tryRemove(2);
  c.set(5_000);
  assert.equal(l.available(), 0);
  c.set(10_500);
  assert.equal(l.available(), 0);
  c.set(11_000);
  assert.equal(l.available(), 1);
});

test("validation", () => {
  for (const bad of [{ capacity: 0, refillPerSec: 1 }, { capacity: 1.5, refillPerSec: 1 }, { capacity: 2, refillPerSec: 0 }, { capacity: 2, refillPerSec: -1 }]) {
    assert.throws(() => createLimiter(bad), { name: "RangeError", message: "invalid limiter options" });
  }
  const l = createLimiter({ capacity: 2, refillPerSec: 1, now: () => 0 });
  for (const n of [0, -1, 1.5]) assert.throws(() => l.tryRemove(n), { name: "RangeError", message: "invalid token count" });
});
`),
    "reference/todos/todos.json": { todos: h03Todos },
    "reference/limiter/src/limiter.mjs": `${H03_LIMITER_DOC.replace(/^\n/, "")}
export function createLimiter({ capacity, refillPerSec, now = Date.now } = {}) {
  if (!Number.isInteger(capacity) || capacity < 1 || !(typeof refillPerSec === "number" && refillPerSec > 0)) {
    throw new RangeError("invalid limiter options");
  }
  let tokens = capacity;
  let last = now();
  const refill = () => {
    const t = now();
    if (t > last) {
      tokens = Math.min(capacity, tokens + ((t - last) / 1000) * refillPerSec);
      last = t;
    }
  };
  return {
    tryRemove(n = 1) {
      if (!Number.isInteger(n) || n < 1) throw new RangeError("invalid token count");
      refill();
      if (tokens + 1e-9 < n) return false;
      tokens -= n;
      return true;
    },
    available() {
      refill();
      return Math.floor(tokens + 1e-9);
    },
  };
}
`,
  },
);

// ---- h04 (H->M): a stable topological sort, then move a module ----------------------
const H04_TOPO_DOC = `
/**
 * Stable topological sort.
 *
 * topoSort(nodes, edges): nodes is an array of distinct ids; edges is an array of [from, to] pairs
 * meaning "from" must come before "to".
 *   - Any edge endpoint that is not in nodes: throw Error("unknown node: <id>") for the first such
 *     endpoint in edge order (from before to).
 *   - Return every node once, respecting all edges. Whenever several nodes are ready, take the one that
 *     comes first in \`nodes\`.
 *   - If no order exists, throw Error("cycle among: <ids>") listing every node that could not be placed,
 *     in their \`nodes\` order, separated by ", ".
 */`;
const H04_USERS = ["src/posts/create.mjs", "src/posts/render.mjs", "src/users/profile.mjs", "src/users/search.mjs", "src/tags/normalize.mjs", "src/feeds/rss.mjs", "src/feeds/atom.mjs"];
const h04User = (file, target) => {
  const depth = file.split("/").length - 2;
  const name = file.split("/").at(-1).replace(".mjs", "");
  return `import { slugify, titleCase } from "${"../".repeat(depth)}util/${target}.mjs";\n\nexport function ${name}(input) {\n  return { slug: slugify(input), title: titleCase(input) };\n}\n`;
};
const H04_STRINGS = `export function slugify(s) {\n  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");\n}\n\nexport function titleCase(s) {\n  return s.replace(/\\b\\w/g, (c) => c.toUpperCase());\n}\n`;
task(
  {
    id: "h04-topo-sort-then-move-module",
    split: "holdout",
    category: "code_generation",
    taskType: "two_phase",
    complexity: "complex",
    description: "Phase 1: implement a stable topological sort with exact errors (reasoning). Phase 2: move src/util/strings.mjs to src/util/text.mjs and update seven importers (mechanical).",
    expectedTools: [...ALL_TOOLS],
    phases: [
      { id: "topo", demands: "reasoning", taskType: "feature_implementation", description: "Implement topoSort() in src/graph/topo.mjs.", evaluators: [0], doneWhenWritten: ["src/graph/topo.mjs"] },
      { id: "move", demands: "mechanical", taskType: "multi_file_change", description: "Create src/util/text.mjs and point every importer at it.", evaluators: [1, 2] },
    ],
    prompt: `This task has two parts. Do them in order.

1. Implement \`topoSort\` in src/graph/topo.mjs exactly as its documentation comment describes.

2. The helpers in src/util/strings.mjs are moving to src/util/text.mjs. Create src/util/text.mjs with the same exports and behaviour, and change every module that imports "util/strings.mjs" to import "util/text.mjs" instead (keep the relative path style). No module may import strings.mjs afterwards; you may leave the old file in place. Keep the tests passing.`,
    evaluator: {
      type: "all",
      evaluators: [
        { type: "agent_tests", tests: ["test/topo.test.mjs"], hiddenTests: ["test/topo.hidden.test.mjs"] },
        { type: "agent_tests", tests: ["test/text.test.mjs"] },
        {
          type: "agent_files_regex",
          files: [
            { path: "src/util/text.mjs", required: ["^export function slugify\\(", "^export function titleCase\\("] },
            ...H04_USERS.map((f) => ({ path: f, required: ["util/text\\.mjs\";$"], forbidden: ["util/strings\\.mjs"] })),
          ],
        },
      ],
    },
  },
  {
    "workspace/package.json": PKG,
    "workspace/src/graph/topo.mjs": `${H04_TOPO_DOC.replace(/^\n/, "")}
export function topoSort(nodes, edges) {
  throw new Error("not implemented");
}
`,
    "workspace/src/util/strings.mjs": H04_STRINGS,
    ...Object.fromEntries(H04_USERS.map((f) => [`workspace/${f}`, h04User(f, "strings")])),
    "workspace/test/topo.test.mjs": T(`
import { topoSort } from "../src/graph/topo.mjs";

test("a chain", () => {
  assert.deepEqual(topoSort(["c", "b", "a"], [["a", "b"], ["b", "c"]]), ["a", "b", "c"]);
});
`),
    "workspace/test/text.test.mjs": T(`
${H04_USERS.map((f, i) => `import { ${f.split("/").at(-1).replace(".mjs", "")} as u${i} } from "../${f}";`).join("\n")}

test("every importer still works", () => {
  for (const u of [${H04_USERS.map((_, i) => `u${i}`).join(", ")}]) assert.deepEqual(u("hello world"), { slug: "hello-world", title: "Hello World" });
});
`),
    "hidden/test/topo.hidden.test.mjs": T(`
import { topoSort } from "../src/graph/topo.mjs";

test("no edges keeps the given order", () => {
  assert.deepEqual(topoSort(["z", "y", "x"], []), ["z", "y", "x"]);
  assert.deepEqual(topoSort([], []), []);
});

test("ready nodes are taken in nodes order", () => {
  assert.deepEqual(topoSort(["d", "c", "b", "a"], [["a", "d"], ["b", "d"]]), ["c", "b", "a", "d"]);
  assert.deepEqual(topoSort(["a", "b", "c", "d", "e"], [["e", "a"], ["d", "b"]]), ["c", "d", "b", "e", "a"]);
});

test("unknown nodes, first in edge order", () => {
  assert.throws(() => topoSort(["a", "b"], [["a", "b"], ["q", "a"], ["a", "r"]]), { message: "unknown node: q" });
  assert.throws(() => topoSort(["a"], [["a", "r"]]), { message: "unknown node: r" });
});

test("a cycle lists every node that could not be placed, in nodes order", () => {
  assert.throws(() => topoSort(["s", "c", "b", "a"], [["a", "b"], ["b", "c"], ["c", "a"]]), { message: "cycle among: c, b, a" });
  assert.throws(() => topoSort(["x", "y", "z", "w"], [["x", "y"], ["y", "x"], ["y", "z"], ["w", "x"]]), { message: "cycle among: x, y, z" });
});

test("duplicate edges are harmless", () => {
  assert.deepEqual(topoSort(["b", "a"], [["a", "b"], ["a", "b"]]), ["a", "b"]);
});
`),
    "reference/topo/src/graph/topo.mjs": `${H04_TOPO_DOC.replace(/^\n/, "")}
export function topoSort(nodes, edges) {
  const index = new Map(nodes.map((n, i) => [n, i]));
  for (const [from, to] of edges) {
    if (!index.has(from)) throw new Error(\`unknown node: \${from}\`);
    if (!index.has(to)) throw new Error(\`unknown node: \${to}\`);
  }
  const indegree = new Map(nodes.map((n) => [n, 0]));
  const out = new Map(nodes.map((n) => [n, []]));
  for (const [from, to] of edges) {
    out.get(from).push(to);
    indegree.set(to, indegree.get(to) + 1);
  }
  const placed = [];
  const done = new Set();
  for (;;) {
    const next = nodes.find((n) => !done.has(n) && indegree.get(n) === 0);
    if (next === undefined) break;
    done.add(next);
    placed.push(next);
    for (const to of out.get(next)) indegree.set(to, indegree.get(to) - 1);
  }
  if (placed.length < nodes.length) throw new Error(\`cycle among: \${nodes.filter((n) => !done.has(n)).join(", ")}\`);
  return placed;
}
`,
    "reference/move/src/util/text.mjs": H04_STRINGS,
    ...Object.fromEntries(H04_USERS.map((f) => [`reference/move/${f}`, h04User(f, "text")])),
  },
);

put(".", "manifest.json", {
  version: "v3",
  description:
    "Routy session-affinity experiment (issue #13): two-phase agent tasks where the best model changes mid-session (mechanical work any model passes, and reasoning work only strong models pass), in both orders. Stratified dev / holdout split. Pre-registered plan: docs/EXPERIMENT_V3.md. Do not tune on holdout.",
  tasks: ids,
});
console.log(`wrote ${ids.length} tasks to ${ROOT}`);
