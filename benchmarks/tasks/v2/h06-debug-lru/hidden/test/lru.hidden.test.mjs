import { test } from "node:test";
import assert from "node:assert/strict";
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
