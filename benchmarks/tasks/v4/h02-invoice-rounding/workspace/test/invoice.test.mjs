import { test } from "node:test";
import assert from "node:assert/strict";
import { invoice } from "../src/invoice.mjs";

test("tax rounds halves up", () => {
  assert.deepEqual(invoice([{ quantity: 1, unitCents: 1000, taxable: true }], 825), { subtotal: 1000, tax: 83, total: 1083 });
});
