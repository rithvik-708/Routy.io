import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../src/calc.mjs";

test("precedence and grouping", () => {
  assert.equal(evaluate("1 + 2 * 3"), 7);
  assert.equal(evaluate("(1 + 2) * 3"), 9);
  assert.equal(evaluate("10 / 4"), 2.5);
});
test("variables", () => assert.equal(evaluate("x + 1", { x: 41 }), 42));
