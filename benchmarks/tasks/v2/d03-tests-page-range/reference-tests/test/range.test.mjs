import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRange } from "../src/range.mjs";

test("ranges and singles, sorted", () => assert.deepEqual(parseRange("5,1-3"), [1, 2, 3, 5]));
test("inclusive end", () => assert.deepEqual(parseRange("2-4"), [2, 3, 4]));
test("whitespace anywhere", () => assert.deepEqual(parseRange(" 7 , 2 - 3 "), [2, 3, 7]));
test("duplicates removed", () => assert.deepEqual(parseRange("4,4,3-4"), [3, 4]));
test("empty", () => assert.deepEqual(parseRange(""), []));
test("reversed throws RangeError", () => assert.throws(() => parseRange("5-3"), RangeError));
test("bad tokens throw SyntaxError", () => {
  for (const t of ["a", "1-", "0", "2-x", "0-2"]) assert.throws(() => parseRange(t), SyntaxError, t);
});
