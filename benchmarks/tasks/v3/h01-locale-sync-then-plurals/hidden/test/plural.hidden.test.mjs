import { test } from "node:test";
import assert from "node:assert/strict";
import { pluralize } from "../src/plural.mjs";

const all = { zero: "z", one: "o", two: "t", few: "f", many: "m", other: "x" };
const cat = (l, n) => pluralize(l, n, all);

test("en", () => {
  assert.deepEqual([0, 1, 2, 1.5].map((n) => cat("en", n)), ["x", "o", "x", "x"]);
});

test("fr: 0 and 1 are one, 1.5 is other", () => {
  assert.deepEqual([0, 1, 2, 1.5, 0.5].map((n) => cat("fr", n)), ["o", "o", "x", "x", "x"]);
});

test("ru", () => {
  const got = [1, 21, 101, 11, 111, 2, 3, 4, 22, 104, 12, 13, 14, 112, 5, 0, 10, 15, 25, 100, 1.5].map((n) => cat("ru", n));
  assert.deepEqual(got, ["o", "o", "o", "m", "m", "f", "f", "f", "f", "f", "m", "m", "m", "m", "m", "m", "m", "m", "m", "m", "x"]);
});

test("ar", () => {
  const got = [0, 1, 2, 3, 10, 103, 11, 99, 111, 100, 101, 102, 200, 2.5].map((n) => cat("ar", n));
  assert.deepEqual(got, ["z", "o", "t", "f", "f", "f", "m", "m", "m", "x", "x", "x", "x", "x"]);
});

test("missing category falls back to other; {n} is replaced everywhere", () => {
  assert.equal(pluralize("ru", 3, { one: "{n} файл", other: "{n} of {n}" }), "3 of 3");
});

test("unsupported locale", () => {
  assert.throws(() => pluralize("pt", 1, all), { name: "RangeError", message: "unsupported locale: pt" });
});
