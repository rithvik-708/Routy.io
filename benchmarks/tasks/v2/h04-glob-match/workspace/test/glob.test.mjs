import { test } from "node:test";
import assert from "node:assert/strict";
import { match } from "../src/glob.mjs";

test("star within a segment", () => {
  assert.equal(match("*.js", "app.js"), true);
  assert.equal(match("*.js", "src/app.js"), false);
  assert.equal(match("src/*.js", "src/app.js"), true);
});
test("question mark", () => {
  assert.equal(match("?.md", "a.md"), true);
  assert.equal(match("?.md", "ab.md"), false);
});
