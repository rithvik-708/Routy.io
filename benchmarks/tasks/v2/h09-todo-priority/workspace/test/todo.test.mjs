import { test } from "node:test";
import assert from "node:assert/strict";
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
test("round trip", () => assert.equal(dump(load("[ ] a\n[x] b\n")), "[ ] a\n[x] b\n"));
