import { test } from "node:test";
import assert from "node:assert/strict";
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
