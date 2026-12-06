import { test } from "node:test";
import assert from "node:assert/strict";
import { requireFields, isEmail } from "../src/validate.mjs";

test("requireFields", () => {
  assert.doesNotThrow(() => requireFields({ a: 1, b: 0 }, ["a", "b"]));
  assert.throws(() => requireFields({ a: "" }, ["a"]), { message: "missing field: a" });
  assert.throws(() => requireFields({}, ["x", "y"]), { message: "missing field: x" });
});
test("isEmail", () => {
  assert.equal(isEmail("a@b.co"), true);
  assert.equal(isEmail("A@B.ORG"), true);
  assert.equal(isEmail("a@b"), false);
  assert.equal(isEmail("a b@c.de"), false);
  assert.equal(isEmail("a@b.c"), false);
});
