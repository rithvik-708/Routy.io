import { test } from "node:test";
import assert from "node:assert/strict";
import { satisfies } from "../src/satisfies.mjs";

test("exact", () => {
  assert.equal(satisfies("1.2.3", "1.2.3"), true);
  assert.equal(satisfies("1.2.4", "1.2.3"), false);
});
test("caret, major >= 1", () => {
  assert.equal(satisfies("1.9.0", "^1.2.3"), true);
  assert.equal(satisfies("2.0.0", "^1.2.3"), false);
  assert.equal(satisfies("1.2.2", "^1.2.3"), false);
});
test("comparators", () => {
  assert.equal(satisfies("1.0.0", ">=1.0.0"), true);
  assert.equal(satisfies("0.9.9", ">=1.0.0"), false);
});
