import { test } from "node:test";
import assert from "node:assert/strict";
import { checkout } from "../src/cart.mjs";

const items = [{ qty: 2, price: 1500 }, { qty: 1, price: 2000 }];

test("no codes", () => {
  assert.deepEqual(checkout(items, { region: "OR" }), { subtotal: 5000, discount: 0, tax: 0, total: 5000 });
});

test("percentage codes do not stack", () => {
  const r = checkout(items, { codes: ["SAVE10", "SAVE25"], region: "OR" });
  assert.equal(r.discount, 1250);
  assert.equal(r.total, 3750);
});
