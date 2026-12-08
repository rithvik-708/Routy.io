import { test } from "node:test";
import assert from "node:assert/strict";
import { diffLines } from "../src/diff.mjs";

test("identical inputs are all equal", () => {
  assert.deepEqual(diffLines("a\nb", "a\nb"), [
    { op: "equal", line: "a" },
    { op: "equal", line: "b" },
  ]);
});
