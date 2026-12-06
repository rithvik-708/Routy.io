import { test } from "node:test";
import assert from "node:assert/strict";
import { Inventory } from "../src/inventory.mjs";

test("reserve reduces availability", () => {
  const inv = new Inventory({ apple: 10 });
  inv.reserve("o1", "apple", 3);
  assert.equal(inv.available("apple"), 7);
});

test("reservations of different orders add up (no overselling)", () => {
  const inv = new Inventory({ apple: 10 });
  inv.reserve("o1", "apple", 6);
  inv.reserve("o2", "apple", 3);
  assert.equal(inv.available("apple"), 1);
  assert.throws(() => inv.reserve("o3", "apple", 2), { message: "insufficient stock: apple" });
});
