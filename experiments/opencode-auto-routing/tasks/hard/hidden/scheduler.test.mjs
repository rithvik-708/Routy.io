// Hidden tests for the hard task. Copied next to the agent's workspace after the run; never shown to the agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runJobs } from "../src/scheduler.js";

const noSleep = { sleep: async () => {} };
const job = (id, extra = {}) => ({ id, run: () => id.toUpperCase(), ...extra });
/** A run whose promise the test settles by hand. */
function gate() {
  let resolve, reject;
  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setImmediate(r));

// ---- results and report --------------------------------------------------------------------

test("runs independent jobs and reports their results", async () => {
  const r = await runJobs([job("a"), job("b")]);
  assert.deepEqual(r, { results: { a: "A", b: "B" }, failed: {}, skipped: [], order: ["a", "b"] });
});

test("an empty job list resolves to an empty report", async () => {
  assert.deepEqual(await runJobs([]), { results: {}, failed: {}, skipped: [], order: [] });
});

test("async runs are awaited", async () => {
  const r = await runJobs([{ id: "a", run: async () => 41 + 1 }]);
  assert.equal(r.results.a, 42);
});

test("ctx.results holds exactly the dependencies' results", async () => {
  let seen;
  await runJobs([job("a"), job("b"), { id: "c", deps: ["a"], run: (ctx) => ((seen = ctx.results), "C") }]);
  assert.deepEqual(seen, { a: "A" });
});

// ---- ordering ----------------------------------------------------------------------------

test("dependencies run before their dependents", async () => {
  const r = await runJobs([job("c", { deps: ["b"] }), job("b", { deps: ["a"] }), job("a")]);
  assert.deepEqual(r.order, ["a", "b", "c"]);
});

test("higher priority starts first among ready jobs", async () => {
  const r = await runJobs([job("low", { priority: 1 }), job("high", { priority: 5 }), job("mid", { priority: 3 })]);
  assert.deepEqual(r.order, ["high", "mid", "low"]);
});

test("equal priorities keep input order", async () => {
  const r = await runJobs([job("x"), job("y", { priority: 0 }), job("z")]);
  assert.deepEqual(r.order, ["x", "y", "z"]);
});

test("a job that becomes ready competes on priority with jobs already waiting", async () => {
  // a and b are ready at the start (a first: input order). When a finishes, c (priority 10)
  // becomes ready and starts before b, which has been waiting since the start.
  const r = await runJobs([job("a"), job("b"), job("c", { deps: ["a"], priority: 10 })]);
  assert.deepEqual(r.order, ["a", "c", "b"]);
});

test("priority ties among newly ready jobs keep input order", async () => {
  const r = await runJobs([job("root"), job("p", { deps: ["root"] }), job("q", { deps: ["root"] })]);
  assert.deepEqual(r.order, ["root", "p", "q"]);
});

// ---- concurrency -------------------------------------------------------------------------

test("concurrency 1 (the default) runs one job at a time", async () => {
  let running = 0;
  let peak = 0;
  const run = async () => {
    peak = Math.max(peak, ++running);
    await tick();
    running--;
  };
  await runJobs(["a", "b", "c"].map((id) => ({ id, run })));
  assert.equal(peak, 1);
});

test("never runs more than concurrency jobs at once, and uses all of it", async () => {
  let running = 0;
  let peak = 0;
  const run = async () => {
    peak = Math.max(peak, ++running);
    await tick();
    await tick();
    running--;
  };
  await runJobs(["a", "b", "c", "d", "e"].map((id) => ({ id, run })), { concurrency: 2 });
  assert.equal(peak, 2);
});

test("a freed slot goes to the highest-priority ready job", async () => {
  const g = gate();
  const r = runJobs(
    [
      { id: "slow", priority: 9, run: () => g.promise },
      job("fast", { priority: 8 }),
      job("p1", { priority: 1 }),
      job("p5", { priority: 5 }),
    ],
    { concurrency: 2 },
  );
  await tick();
  g.resolve("S");
  const report = await r;
  assert.deepEqual(report.order, ["slow", "fast", "p5", "p1"]);
});

test("independent work keeps running while another job is slow", async () => {
  const g = gate();
  const done = [];
  const p = runJobs(
    [
      { id: "slow", run: () => g.promise.then(() => done.push("slow")) },
      { id: "a", run: () => done.push("a") },
      { id: "b", deps: ["a"], run: () => done.push("b") },
    ],
    { concurrency: 2 },
  );
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(done, ["a", "b"]);
  g.resolve();
  await p;
  assert.deepEqual(done, ["a", "b", "slow"]);
});

// ---- retries -----------------------------------------------------------------------------

test("retries a failing job and passes the attempt number", async () => {
  const attempts = [];
  const r = await runJobs([{ id: "a", run: (ctx) => { attempts.push(ctx.attempt); if (ctx.attempt < 3) throw new Error("flaky"); return "ok"; } }], { retries: 2, ...noSleep });
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.equal(r.results.a, "ok");
});

test("backs off exponentially before each retry", async () => {
  const waits = [];
  await runJobs([{ id: "a", run: () => { throw new Error("no"); } }], { retries: 3, backoffMs: 100, sleep: async (ms) => void waits.push(ms) });
  assert.deepEqual(waits, [100, 200, 400]);
});

test("a rejected promise counts as a failure", async () => {
  const r = await runJobs([{ id: "a", run: async () => { throw new Error("boom"); } }]);
  assert.deepEqual(r.failed, { a: "boom" });
});

test("reports the last attempt's message after the retries run out", async () => {
  const r = await runJobs([{ id: "a", run: (ctx) => { throw new Error(`fail ${ctx.attempt}`); } }], { retries: 1, ...noSleep });
  assert.deepEqual(r.failed, { a: "fail 2" });
  assert.deepEqual(r.results, {});
});

test("no retries by default", async () => {
  let calls = 0;
  await runJobs([{ id: "a", run: () => { calls++; throw new Error("x"); } }]);
  assert.equal(calls, 1);
});

test("a retrying job keeps its slot while it waits", async () => {
  const g = gate();
  const order = [];
  const p = runJobs(
    [
      { id: "flaky", priority: 1, run: (ctx) => { order.push(`flaky${ctx.attempt}`); if (ctx.attempt === 1) throw new Error("x"); } },
      { id: "other", run: () => void order.push("other") },
    ],
    { concurrency: 1, retries: 1, sleep: () => g.promise },
  );
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(order, ["flaky1"]);
  g.resolve();
  await p;
  assert.deepEqual(order, ["flaky1", "flaky2", "other"]);
});

// ---- failure and skipping ------------------------------------------------------------------

test("skips every job that depends on a failed one, transitively, and never runs them", async () => {
  let ran = false;
  const r = await runJobs([
    { id: "a", run: () => { throw new Error("bad"); } },
    { id: "b", deps: ["a"], run: () => (ran = true) },
    { id: "c", deps: ["b"], run: () => (ran = true) },
    job("d"),
  ]);
  assert.equal(ran, false);
  assert.deepEqual(r.failed, { a: "bad" });
  assert.deepEqual(r.skipped, ["b", "c"]);
  assert.deepEqual(r.results, { d: "D" });
  assert.deepEqual(r.order, ["a", "d"]);
});

test("a job with one failed and one successful dependency is skipped", async () => {
  const r = await runJobs([job("ok"), { id: "bad", run: () => { throw new Error("x"); } }, job("both", { deps: ["ok", "bad"] })]);
  assert.deepEqual(r.skipped, ["both"]);
});

test("skipped jobs are listed in input order", async () => {
  const r = await runJobs([job("z", { deps: ["y"] }), { id: "x", run: () => { throw new Error("x"); } }, job("y", { deps: ["x"] })]);
  assert.deepEqual(r.skipped, ["z", "y"]);
});

// ---- validation --------------------------------------------------------------------------

const rejectsWith = async (jobs, message) => {
  let calls = 0;
  const counted = jobs.map((j) => ({ ...j, run: () => calls++ }));
  await assert.rejects(runJobs(counted), (e) => e instanceof Error && e.message === message);
  assert.equal(calls, 0, "no job may run when validation fails");
};

test("rejects duplicate ids", () => rejectsWith([job("a"), job("b"), job("a")], "duplicate job id: a"));

test("rejects unknown dependencies", () => rejectsWith([job("a"), job("b", { deps: ["a", "nope"] })], "unknown dependency: b -> nope"));

test("rejects a two-job cycle", () => rejectsWith([job("a", { deps: ["b"] }), job("b", { deps: ["a"] })], "dependency cycle: a -> b -> a"));

test("rejects a self-dependency", () => rejectsWith([job("solo", { deps: ["solo"] })], "dependency cycle: solo -> solo"));

test("reports the first cycle found depth-first in input order", () =>
  rejectsWith(
    [job("start", { deps: ["m"] }), job("m", { deps: ["n"] }), job("n", { deps: ["m"] }), job("x", { deps: ["y"] }), job("y", { deps: ["x"] })],
    "dependency cycle: m -> n -> m",
  ));

test("rejects malformed jobs with a TypeError", async () => {
  await assert.rejects(runJobs([{ id: "", run: () => 1 }]), TypeError);
  await assert.rejects(runJobs([{ id: "a" }]), TypeError);
  await assert.rejects(runJobs([null]), TypeError);
});

test("rejects invalid options", async () => {
  await assert.rejects(runJobs([job("a")], { concurrency: 0 }), RangeError);
  await assert.rejects(runJobs([job("a")], { concurrency: 1.5 }), RangeError);
  await assert.rejects(runJobs([job("a")], { retries: -1 }), RangeError);
  await assert.rejects(runJobs([job("a")], { backoffMs: -5 }), RangeError);
  await assert.rejects(runJobs([job("a")], { sleep: 3 }), TypeError);
});
