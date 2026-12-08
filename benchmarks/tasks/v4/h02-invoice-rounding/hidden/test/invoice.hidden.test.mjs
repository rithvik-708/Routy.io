import { test } from "node:test";
import assert from "node:assert/strict";
import { invoice } from "../src/invoice.mjs";
import { lineAmount } from "../src/lines.mjs";

test("a discounted line rounds once, after the discount, halves up", () => {
  assert.equal(lineAmount({ quantity: 1, unitCents: 105, discountPct: 50 }), 53);
  assert.equal(lineAmount({ quantity: 3, unitCents: 333, discountPct: 10 }), 899);
  assert.equal(lineAmount({ quantity: 2, unitCents: 250 }), 500);
});

test("only taxable lines are taxed", () => {
  const r = invoice([{ quantity: 1, unitCents: 1000, taxable: true }, { quantity: 1, unitCents: 5000 }], 1000);
  assert.deepEqual(r, { subtotal: 6000, tax: 100, total: 6100 });
});

test("tax rounds to the nearest cent, halves up, on the taxable sum", () => {
  assert.equal(invoice([{ quantity: 1, unitCents: 199, taxable: true }, { quantity: 1, unitCents: 1, taxable: true }], 825).tax, 17);
  assert.equal(invoice([{ quantity: 1, unitCents: 1200, taxable: true }], 825).tax, 99);
  assert.equal(invoice([{ quantity: 1, unitCents: 1006, taxable: true }], 825).tax, 83);
});

test("a full invoice", () => {
  const r = invoice(
    [
      { quantity: 2, unitCents: 1250, discountPct: 15, taxable: true },
      { quantity: 1, unitCents: 999, taxable: false },
      { quantity: 3, unitCents: 105, discountPct: 50, taxable: true },
    ],
    700,
  );
  assert.deepEqual(r, { subtotal: 3282, tax: 160, total: 3442 });
});

test("no lines", () => assert.deepEqual(invoice([], 825), { subtotal: 0, tax: 0, total: 0 }));
