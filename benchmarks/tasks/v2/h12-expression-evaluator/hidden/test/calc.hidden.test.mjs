import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../src/calc.mjs";

const values = [
  ["7 % 4", 3], ["8 - 3 - 2", 3], ["16 / 4 / 2", 2], ["-2^2", -4], ["2^3^2", 512], ["2^-1", 0.5], ["--3", 3], ["+4", 4],
  ["2 * -3", -6], ["(2)^(1+1)", 4], ["max(1, 5, 3) + min(4, 2)", 7], ["abs(-3 - 4)", 7], ["max(2)", 2], [" 4 ", 4],
  ["0.5 * 4", 2], ["((1))", 1], ["1 - -1", 2],
];
for (const [e, want] of values) test(e, () => assert.equal(evaluate(e), want));
test("variables in expressions", () => assert.equal(evaluate("x * (y + 1)", { x: 2, y: 3 }), 8));
test("division by zero", () => {
  assert.throws(() => evaluate("1 / 0"), { name: "RangeError", message: "division by zero" });
  assert.throws(() => evaluate("5 % (2 - 2)"), RangeError);
});
test("unknown names", () => {
  assert.throws(() => evaluate("foo + 1"), { name: "ReferenceError", message: "unknown variable: foo" });
  assert.throws(() => evaluate("nope(1)"), { name: "ReferenceError", message: "unknown function: nope" });
});
test("syntax errors", () => {
  for (const e of ["", "1 +", "(1", "1)", "1 2", "2 $ 3", "abs(1, 2)", "max()", "* 3"]) assert.throws(() => evaluate(e), SyntaxError, e);
});
