import { test } from "node:test";
import assert from "node:assert/strict";
import { wrap } from "../src/wrap.mjs";

test("greedy filling; a line of exactly width fits", () => {
  assert.deepEqual(wrap("the quick brown fox", 9), ["the quick", "brown fox"]);
  assert.deepEqual(wrap("ab cd", 5), ["ab cd"]);
});

test("long words are split into width-sized chunks", () => {
  assert.deepEqual(wrap("abcdefghij", 4), ["abcd", "efgh", "ij"]);
  assert.deepEqual(wrap("x abcdef", 3), ["x", "abc", "def"]);
});

test("any whitespace separates words; edges are ignored", () => {
  assert.deepEqual(wrap("  one\ttwo\nthree  ", 20), ["one two three"]);
});

test("empty text gives no lines", () => {
  assert.deepEqual(wrap("", 5), []);
  assert.deepEqual(wrap("   ", 5), []);
});

test("width must be a positive integer", () => {
  for (const w of [0, -1, 2.5]) assert.throws(() => wrap("a b", w), RangeError);
});
