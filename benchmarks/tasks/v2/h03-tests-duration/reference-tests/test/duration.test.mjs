import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "../src/duration.mjs";

test("examples", () => {
  assert.equal(parseDuration("1h30m"), 5400000);
  assert.equal(parseDuration("90s"), 90000);
  assert.equal(parseDuration("2d4h"), 187200000);
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(parseDuration("1m0s"), 60000);
  assert.equal(parseDuration("1s500ms"), 1500);
});
test("order and repetition", () => {
  assert.throws(() => parseDuration("1s1m"), SyntaxError);
  assert.throws(() => parseDuration("1m2m"), SyntaxError);
});
test("malformed", () => {
  for (const t of ["", "1 h", "-1h", "1.5h", "h", "1x"]) assert.throws(() => parseDuration(t), SyntaxError, t);
  assert.throws(() => parseDuration(5), TypeError);
});
