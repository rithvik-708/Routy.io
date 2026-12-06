import { test } from "node:test";
import assert from "node:assert/strict";
import { Inventory } from "../src/inventory.mjs";

test("same order, same sku adds up", () => {
  const inv = new Inventory({ pear: 5 });
  inv.reserve("o1", "pear", 2);
  inv.reserve("o1", "pear", 2);
  assert.equal(inv.available("pear"), 1);
  assert.throws(() => inv.reserve("o1", "pear", 2), { message: "insufficient stock: pear" });
  assert.equal(inv.available("pear"), 1);
});
test("release frees every sku of the order", () => {
  const inv = new Inventory({ a: 3, b: 3 });
  inv.reserve("o1", "a", 1);
  inv.reserve("o1", "b", 2);
  inv.reserve("o2", "a", 1);
  assert.equal(inv.release("o1"), true);
  assert.equal(inv.available("a"), 2);
  assert.equal(inv.available("b"), 3);
  assert.equal(inv.release("o1"), false);
  assert.equal(inv.release("nope"), false);
});
test("commit removes stock once and closes the order", () => {
  const inv = new Inventory({ a: 10 });
  inv.reserve("o1", "a", 4);
  inv.commit("o1");
  assert.equal(inv.stock("a"), 6);
  assert.equal(inv.available("a"), 6);
  assert.throws(() => inv.commit("o1"), { message: "unknown order: o1" });
  assert.equal(inv.release("o1"), false);
});
test("qty validation", () => {
  const inv = new Inventory({ a: 10 });
  for (const q of [0, -1, 1.5]) assert.throws(() => inv.reserve("o1", "a", q), RangeError);
  assert.equal(inv.available("a"), 10);
});
test("unknown sku", () => {
  const inv = new Inventory({ a: 1 });
  assert.throws(() => inv.available("zz"), { message: "unknown sku: zz" });
  assert.throws(() => inv.reserve("o1", "zz", 1), { message: "unknown sku: zz" });
});
