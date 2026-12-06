import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "./solution.mjs";

test("valid durations", () => {
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("45s"), 45);
  assert.equal(parseDuration("2h"), 7200);
  assert.equal(parseDuration("1h0m5s"), 3605);
  assert.equal(parseDuration("90m"), 5400);
  assert.equal(parseDuration("0s"), 0);
  assert.equal(parseDuration("10h59m59s"), 39599);
});

test("invalid durations throw", () => {
  for (const bad of ["", "1x", "30m1h", "1h1h", "1.5h", "-1h", " 1h", "1h ", "h", "1", "1H", "1h30", 5, null, undefined]) {
    assert.throws(() => parseDuration(bad), Error, String(bad));
  }
});
