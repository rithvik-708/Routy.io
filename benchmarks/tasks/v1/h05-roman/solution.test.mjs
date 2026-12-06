import { test } from "node:test";
import assert from "node:assert/strict";
import { toRoman } from "./solution.mjs";

test("converts", () => {
  const cases = { 1: "I", 3: "III", 4: "IV", 9: "IX", 14: "XIV", 40: "XL", 58: "LVIII", 90: "XC", 400: "CD", 444: "CDXLIV", 1994: "MCMXCIV", 2026: "MMXXVI", 3999: "MMMCMXCIX" };
  for (const [n, r] of Object.entries(cases)) assert.equal(toRoman(Number(n)), r, n);
});

test("rejects out-of-range and non-integers", () => {
  for (const bad of [0, -1, 4000, 2.5, NaN, "12", null]) assert.throws(() => toRoman(bad), RangeError, String(bad));
});
