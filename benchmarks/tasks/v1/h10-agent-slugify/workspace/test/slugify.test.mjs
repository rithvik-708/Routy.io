import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.mjs";

test("basic", () => {
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("Already-slug"), "already-slug");
  assert.equal(slugify(""), "");
});

test("whitespace, punctuation and separators collapse to single hyphens", () => {
  assert.equal(slugify("  Trim  me  "), "trim-me");
  assert.equal(slugify("a--b__c"), "a-b-c");
  assert.equal(slugify("Version 2.0 Release!"), "version-2-0-release");
  assert.equal(slugify("What's new?"), "whats-new");
});

test("accents are removed", () => {
  assert.equal(slugify("Crème Brûlée"), "creme-brulee");
  assert.equal(slugify("Ångström Zürich"), "angstrom-zurich");
});

test("maxLength cuts at a word boundary", () => {
  assert.equal(slugify("The quick brown fox", { maxLength: 12 }), "the-quick");
  assert.equal(slugify("The quick brown fox", { maxLength: 9 }), "the-quick");
  assert.equal(slugify("The quick brown fox", { maxLength: 100 }), "the-quick-brown-fox");
  assert.equal(slugify("Supercalifragilistic", { maxLength: 5 }), "super");
});
