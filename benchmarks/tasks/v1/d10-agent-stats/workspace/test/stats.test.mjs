import { test } from "node:test";
import assert from "node:assert/strict";
import { mean, median, mode } from "../src/stats.mjs";

test("mean", () => {
  assert.equal(mean([1, 2, 3, 4]), 2.5);
  assert.throws(() => mean([]), RangeError);
});

test("median", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.equal(median([10, 2, 38, 23, 38, 23, 21]), 23);
  assert.throws(() => median([]), RangeError);
});

test("median does not mutate its input", () => {
  const xs = [3, 1, 2];
  median(xs);
  assert.deepEqual(xs, [3, 1, 2]);
});

test("median sorts numerically", () => {
  assert.equal(median([100, 25, 3]), 25);
});

test("mode", () => {
  assert.equal(mode([1, 2, 2, 3]), 2);
  assert.equal(mode([4, 4, 1, 1, 9]), 1);
  assert.equal(mode([5]), 5);
  assert.equal(mode([-1, -1, 2, 2, 2]), 2);
  assert.throws(() => mode([]), RangeError);
});
