import { test } from "node:test";
import assert from "node:assert/strict";
import { addBusinessDays, isBusinessDay } from "../src/calendar.mjs";

test("zero-padded output", () => assert.equal(addBusinessDays("2026-03-05", 1), "2026-03-06"));
test("several days across a weekend", () => {
  assert.equal(addBusinessDays("2026-03-06", 1), "2026-03-09");
  assert.equal(addBusinessDays("2026-03-05", 3), "2026-03-10");
});
test("month and year boundaries", () => {
  assert.equal(addBusinessDays("2026-05-29", 1), "2026-06-01");
  assert.equal(addBusinessDays("2026-02-27", 1), "2026-03-02");
});
test("negative n goes backwards", () => {
  assert.equal(addBusinessDays("2026-03-09", -1), "2026-03-06");
  assert.equal(addBusinessDays("2026-01-02", -1, ["2026-01-01"]), "2025-12-31");
});
test("n = 0", () => {
  assert.equal(addBusinessDays("2026-03-05", 0), "2026-03-05");
  assert.equal(addBusinessDays("2026-03-07", 0), "2026-03-09");
  assert.equal(addBusinessDays("2026-12-25", 0, ["2026-12-25"]), "2026-12-28");
});
test("isBusinessDay", () => {
  assert.equal(isBusinessDay("2026-12-24"), true);
  assert.equal(isBusinessDay("2026-12-25", ["2026-12-25"]), false);
  assert.equal(isBusinessDay("2026-12-26"), false);
});
test("validation", () => {
  assert.throws(() => addBusinessDays("2026-03-05", 1.5), RangeError);
  assert.throws(() => addBusinessDays("2026-3-5", 1), TypeError);
});
