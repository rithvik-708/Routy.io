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
