import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeIntervals } from "./solution.mjs";

test("merges overlapping and touching intervals", () => {
  assert.deepEqual(mergeIntervals([[1, 3], [2, 6], [8, 10], [15, 18]]), [[1, 6], [8, 10], [15, 18]]);
  assert.deepEqual(mergeIntervals([[1, 4], [4, 5]]), [[1, 5]]);
  assert.deepEqual(mergeIntervals([[5, 7], [1, 2], [2, 3], [6, 6]]), [[1, 3], [5, 7]]);
  assert.deepEqual(mergeIntervals([[1, 10], [2, 3], [4, 5]]), [[1, 10]]);
  assert.deepEqual(mergeIntervals([[-5, -1], [-2, 0]]), [[-5, 0]]);
});

test("edge cases", () => {
  assert.deepEqual(mergeIntervals([]), []);
  assert.deepEqual(mergeIntervals([[3, 3]]), [[3, 3]]);
});

test("does not mutate input", () => {
  const input = [[3, 4], [1, 2], [2, 3]];
  const copy = JSON.parse(JSON.stringify(input));
  const out = mergeIntervals(input);
  assert.deepEqual(input, copy);
  assert.notEqual(out, input);
  out[0][0] = 99;
  assert.deepEqual(input, copy);
});
