import { test } from "node:test";
import assert from "node:assert/strict";
import { chunk, flatten } from "./solution.mjs";

test("chunk", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
  assert.deepEqual(chunk([1], 5), [[1]]);
  assert.deepEqual(chunk([], 3), []);
  assert.deepEqual(chunk([1, 2, 3], 1), [[1], [2], [3]]);
});

test("chunk rejects bad sizes", () => {
  for (const s of [0, -1, 1.5, NaN]) assert.throws(() => chunk([1, 2], s), RangeError, String(s));
});

test("flatten", () => {
  assert.deepEqual(flatten([[1, 2], [3], []]), [1, 2, 3]);
  assert.deepEqual(flatten([]), []);
  assert.deepEqual(flatten(chunk([1, 2, 3, 4, 5], 2)), [1, 2, 3, 4, 5]);
});
