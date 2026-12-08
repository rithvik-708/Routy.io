import { test } from "node:test";
import assert from "node:assert/strict";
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
  const text = "[ ] (high) a\n[x] b\n[ ] (low) c\n";
  assert.equal(dump(load(text)), text);
  assert.deepEqual(load(text).map((t) => t.priority), ["high", "normal", "low"]);
});
