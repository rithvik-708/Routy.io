import { test } from "node:test";
import assert from "node:assert/strict";
import { checkout } from "../src/cart.mjs";

const items = [{ qty: 2, price: 1500 }, { qty: 1, price: 2000 }];

test("tax is charged on the discounted subtotal", () => {
  assert.deepEqual(checkout(items, { codes: ["SAVE10"], region: "CA" }), { subtotal: 5000, discount: 500, tax: 326, total: 4826 });
});
test("percentage before fixed regardless of code order", () => {
  assert.equal(checkout(items, { codes: ["FIVEOFF", "SAVE10"], region: "OR" }).total, 4000);
  assert.equal(checkout(items, { codes: ["SAVE10", "FIVEOFF", "TWOOFF"], region: "OR" }).total, 3800);
});
test("largest percentage wins in any order", () => {
  assert.equal(checkout(items, { codes: ["SAVE25", "SAVE10"], region: "OR" }).total, 3750);
});
test("duplicate codes count once", () => {
  assert.equal(checkout(items, { codes: ["FIVEOFF", "FIVEOFF"], region: "OR" }).total, 4500);
});
test("unknown code and region throw", () => {
  assert.throws(() => checkout(items, { codes: ["save10"], region: "OR" }), { message: "unknown code: save10" });
  assert.throws(() => checkout(items, { region: "TX" }), { message: "unknown region: TX" });
});
test("never below zero, and no tax on zero", () => {
  assert.deepEqual(checkout([{ qty: 1, price: 300 }], { codes: ["FIVEOFF"], region: "NY" }), { subtotal: 300, discount: 300, tax: 0, total: 0 });
});
test("rounding of percentage and tax", () => {
  assert.deepEqual(checkout([{ qty: 3, price: 333 }], { codes: ["SAVE25"], region: "NY" }), { subtotal: 999, discount: 250, tax: 30, total: 779 });
});
