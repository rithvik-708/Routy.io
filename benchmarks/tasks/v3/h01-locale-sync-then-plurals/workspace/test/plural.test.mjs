import { test } from "node:test";
import assert from "node:assert/strict";
import { pluralize } from "../src/plural.mjs";

test("English", () => {
  assert.equal(pluralize("en", 1, { one: "{n} file", other: "{n} files" }), "1 file");
  assert.equal(pluralize("en", 2, { one: "{n} file", other: "{n} files" }), "2 files");
});
