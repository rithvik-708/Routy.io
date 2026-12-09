import { test } from "node:test";
import assert from "node:assert/strict";
import { occurrences } from "../src/recur.mjs";

test("count returns exactly that many dates", () => {
  assert.deepEqual(occurrences("2026-01-05", { every: "day", count: 3 }), ["2026-01-05", "2026-01-06", "2026-01-07"]);
  assert.deepEqual(occurrences("2026-01-05", { every: 10, count: 1 }), ["2026-01-05"]);
});

test("until is inclusive, and the earlier of count and until wins", () => {
  assert.deepEqual(occurrences("2026-01-01", { every: 2, until: "2026-01-05" }), ["2026-01-01", "2026-01-03", "2026-01-05"]);
  assert.deepEqual(occurrences("2026-01-01", { every: 2, until: "2026-01-09", count: 2 }), ["2026-01-01", "2026-01-03"]);
  assert.deepEqual(occurrences("2026-01-01", { every: 2, until: "2026-01-03", count: 9 }), ["2026-01-01", "2026-01-03"]);
});

test("weekend dates move to Monday without shifting later dates", () => {
  // 2026-01-03 is a Saturday.
  assert.deepEqual(occurrences("2026-01-03", { every: "week", count: 2, skipWeekends: true }), ["2026-01-05", "2026-01-12"]);
  // Every 3 days from Thursday 2026-01-01: Thu 01, Sun 04 -> Mon 05, Wed 07, Sat 10 -> Mon 12.
  assert.deepEqual(occurrences("2026-01-01", { every: 3, count: 4, skipWeekends: true }), ["2026-01-01", "2026-01-05", "2026-01-07", "2026-01-12"]);
});

test("daily with skipWeekends returns each Monday once and counts returned dates", () => {
  // Fri 2026-01-02, Sat 03 -> Mon 05, Sun 04 -> Mon 05 (once), Mon 05 (once), Tue 06.
  assert.deepEqual(occurrences("2026-01-02", { every: "day", count: 3, skipWeekends: true }), ["2026-01-02", "2026-01-05", "2026-01-06"]);
});

test("until applies to scheduled dates, before moving", () => {
  assert.deepEqual(occurrences("2026-01-02", { every: "day", until: "2026-01-04", skipWeekends: true }), ["2026-01-02", "2026-01-05"]);
});

test("count or until is required", () => {
  assert.throws(() => occurrences("2026-01-01", { every: "day" }), { message: "count or until required" });
});
