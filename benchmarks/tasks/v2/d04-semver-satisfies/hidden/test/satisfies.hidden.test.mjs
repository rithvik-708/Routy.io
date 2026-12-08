import { test } from "node:test";
import assert from "node:assert/strict";
import { satisfies } from "../src/satisfies.mjs";

const cases = [
  ["1.2.3", "=1.2.3", true],
  ["1.2.3", "<1.2.3", false], ["1.2.2", "<1.2.3", true], ["1.2.3", "<=1.2.3", true], ["1.2.4", ">1.2.3", true], ["1.2.3", ">1.2.3", false],
  ["1.2.9", "1.2.x", true], ["1.3.0", "1.2.x", false], ["1.2.0", "1.2.*", true], ["1.9.9", "1.x", true], ["2.0.0", "1.x", false], ["1.4.0", "1", true],
  ["9.9.9", "*", true], ["0.0.1", "x", true],
  ["1.2.9", "~1.2.3", true], ["1.3.0", "~1.2.3", false], ["1.2.2", "~1.2.3", false], ["1.2.0", "~1.2", true], ["1.9.0", "~1", true], ["2.0.0", "~1", false],
  ["0.2.9", "^0.2.3", true], ["0.3.0", "^0.2.3", false], ["0.0.3", "^0.0.3", true], ["0.0.4", "^0.0.3", false], ["1.0.0", "^0.2.3", false],
  ["1.3.0", ">=1.2.0 <1.5.0", true], ["1.5.0", ">=1.2.0 <1.5.0", false], ["1.1.9", ">=1.2.0 <1.5.0", false],
  ["2.1.0", "^1.0.0 || ^2.0.0", true], ["3.0.0", "^1.0.0 || ^2.0.0", false], ["0.5.0", "<0.6.0 || >=3.0.0", true],
  ["1.4.0", ">=1.0.0  <2.0.0 || 3.x", true], ["3.2.1", ">=1.0.0  <2.0.0 || 3.x", true],
];
for (const [v, r, want] of cases) test(`${v} ${r}`, () => assert.equal(satisfies(v, r), want));

test("invalid ranges throw TypeError", () => {
  for (const r of ["^", ">=a.b.c", "1.2.3.4", "~>1.2"]) assert.throws(() => satisfies("1.0.0", r), TypeError, r);
});
