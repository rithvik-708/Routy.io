import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMoney } from "../src/money.mjs";

test("shared formatMoney", () => {
  assert.equal(formatMoney(0), "$0.00");
  assert.equal(formatMoney(7), "$0.07");
  assert.equal(formatMoney(123456789), "$1,234,567.89");
  assert.equal(formatMoney(-100), "-$1.00");
  assert.equal(formatMoney(99999), "$999.99");
});
