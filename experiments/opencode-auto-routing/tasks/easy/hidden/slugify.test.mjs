// Hidden tests for the easy task. Copied next to the agent's workspace after the run; never shown to the agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { capitalize, slugify } from "../src/strings.js";

test("joins words with hyphens and lowercases", () => assert.equal(slugify("Hello World"), "hello-world"));
test("trims", () => assert.equal(slugify("  Hi  "), "hi"));
test("collapses runs of separators", () => assert.equal(slugify("a  --  b"), "a-b"));
test("drops punctuation", () => assert.equal(slugify("Rock & Roll!"), "rock-roll"));
test("strips hyphens at both ends", () => assert.equal(slugify("--x--"), "x"));
test("keeps digits", () => assert.equal(slugify("Top 10 Tips"), "top-10-tips"));
test("treats non a-z letters as separators", () => assert.equal(slugify("Crème brûlée"), "cr-me-br-l-e"));
test("empty and symbol-only input give an empty slug", () => {
  assert.equal(slugify(""), "");
  assert.equal(slugify("!!!"), "");
});
test("throws a TypeError for non-strings", () => {
  assert.throws(() => slugify(42), TypeError);
  assert.throws(() => slugify(null), TypeError);
});
test("capitalize still works", () => assert.equal(capitalize("routy"), "Routy"));
