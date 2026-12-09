import { test } from "node:test";
import assert from "node:assert/strict";
import { cartLine } from "../src/cart.mjs";
import { receiptTotal } from "../src/receipt.mjs";
import { reportRow } from "../src/report.mjs";

test("formatting through every module", () => {
  assert.equal(cartLine({ name: "Desk", cents: 123450, quantity: 2 }), "Desk: $2,469.00");
  assert.equal(receiptTotal([{ cents: 5 }, { cents: 100 }]), "Total: $1.05");
  assert.equal(reportRow({ label: "Q1", cents: 100000000, refundCents: 350 }), "Q1 | $1,000,000.00 | -$3.50");
});
