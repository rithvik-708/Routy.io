import { test } from "node:test";
import assert from "node:assert/strict";
import { binarySearch, lowerBound } from "./solution.mjs";

const xs = [1, 3, 5, 7, 9, 11];

test("binarySearch finds every element and rejects missing ones", () => {
  xs.forEach((x, i) => assert.equal(binarySearch(xs, x), i));
  for (const m of [0, 2, 4, 12]) assert.equal(binarySearch(xs, m), -1);
  assert.equal(binarySearch([], 1), -1);
  assert.equal(binarySearch([4], 4), 0);
});

test("lowerBound", () => {
  assert.equal(lowerBound(xs, 0), 0);
  assert.equal(lowerBound(xs, 1), 0);
  assert.equal(lowerBound(xs, 4), 2);
  assert.equal(lowerBound(xs, 11), 5);
  assert.equal(lowerBound(xs, 12), 6);
  assert.equal(lowerBound([], 3), 0);
  assert.equal(lowerBound([2, 2, 2], 2), 0);
});
