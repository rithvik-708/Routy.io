import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRun } from "../src/cron.mjs";

test("strictly after from, at whole minutes", () => {
  assert.equal(nextRun("*/15 * * * *", "2026-03-04T10:15:00Z"), "2026-03-04T10:30:00.000Z");
  assert.equal(nextRun("* * * * *", "2026-03-04T10:15:59.900Z"), "2026-03-04T10:16:00.000Z");
});

test("weekdays at 09:00, rolling over a weekend", () => {
  // 2026-03-06 is a Friday.
  assert.equal(nextRun("0 9 * * 1-5", "2026-03-06T17:00:00Z"), "2026-03-09T09:00:00.000Z");
});

test("lists, ranges and steps on a range", () => {
  assert.equal(nextRun("5,10-12 * * * *", "2026-03-04T10:10:00Z"), "2026-03-04T10:11:00.000Z");
  assert.equal(nextRun("5,10-12 * * * *", "2026-03-04T10:12:00Z"), "2026-03-04T11:05:00.000Z");
  assert.equal(nextRun("10-30/10 4 * * *", "2026-03-04T04:20:00Z"), "2026-03-04T04:30:00.000Z");
  assert.equal(nextRun("10-30/10 4 * * *", "2026-03-04T04:30:00Z"), "2026-03-05T04:10:00.000Z");
});

test("day-of-month OR day-of-week when both are restricted", () => {
  // The 13th, or any Friday: from Sat 2026-03-07, the next is the 13th (also a Friday); from the 13th, Fri the 20th.
  assert.equal(nextRun("0 0 13 * 5", "2026-03-07T00:00:00Z"), "2026-03-13T00:00:00.000Z");
  assert.equal(nextRun("0 0 13 * 5", "2026-03-13T00:00:00Z"), "2026-03-20T00:00:00.000Z");
  // Only day-of-month restricted.
  assert.equal(nextRun("0 0 1 * *", "2026-03-04T00:00:00Z"), "2026-04-01T00:00:00.000Z");
});

test("leap day, and nothing within 4 years", () => {
  assert.equal(nextRun("30 2 29 2 *", "2026-03-01T00:00:00Z"), "2028-02-29T02:30:00.000Z");
  assert.throws(() => nextRun("0 0 30 2 *", "2026-01-01T00:00:00Z"), { message: "no match within 4 years" });
});

test("invalid expressions", () => {
  for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 7", "5-1 * * * *", "*/0 * * * *", "a * * * *", "1,,2 * * * *"]) {
    assert.throws(() => nextRun(bad, "2026-01-01T00:00:00Z"), { message: "invalid cron expression" }, bad);
  }
});
