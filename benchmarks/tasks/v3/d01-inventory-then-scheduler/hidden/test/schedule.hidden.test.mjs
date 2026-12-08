import { test } from "node:test";
import assert from "node:assert/strict";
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
  for (let i = 0; i + 1 < path.length; i++) assert.ok(after[path[i]].includes(path[i + 1]), `${path[i]} does not depend on ${path[i + 1]}`);
  const members = path.slice(0, -1);
  assert.equal(path[0], [...members].sort()[0]);
});
