import { test } from "node:test";
import assert from "node:assert/strict";
import { getPointer } from "../src/pointer.mjs";

test("reads a nested value", () => {
  assert.equal(getPointer({ a: { b: [10, 20] } }, "/a/b/1"), 20);
});
