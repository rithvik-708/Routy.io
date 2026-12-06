import { test } from "node:test";
import assert from "node:assert/strict";
import { match } from "../src/glob.mjs";

const cases = [
  ["*", "", true], ["*", "a/b", false], ["a*b", "ab", true], ["a*b", "axxb", true], ["?", "/", false],
  ["a/**/b", "a/b", true], ["a/**/b", "a/x/b", true], ["a/**/b", "a/x/y/b", true], ["a/**/b", "a/x/y/c", false],
  ["**/x.js", "x.js", true], ["**/x.js", "a/b/x.js", true], ["**/x.js", "a/b/y.js", false],
  ["src/**", "src/a", true], ["src/**", "src/a/b.js", true], ["src/**", "lib/a", false], ["**", "a/b/c", true],
  ["a**b", "axxb", true], ["a**b", "ax/xb", false],
  ["[abc].txt", "b.txt", true], ["[abc].txt", "d.txt", false], ["file[0-9].log", "file7.log", true], ["file[0-9].log", "filex.log", false],
  ["[!abc]x", "dx", true], ["[!abc]x", "ax", false], ["a[!b]c", "a/c", false], ["a[b-d]c", "a/c", false],
  ["\\*.js", "*.js", true], ["\\*.js", "a.js", false], ["a\\?", "a?", true], ["a\\?", "ab", false],
  ["a.b", "a.b", true], ["a.b", "axb", false], ["(x)+", "(x)+", true], ["$^", "$^", true], ["A*", "abc", false],
];
for (const [p, s, want] of cases) test(p + " ~ " + s, () => assert.equal(match(p, s), want));

test("syntax errors", () => {
  assert.throws(() => match("a[bc", "ab"), SyntaxError);
  assert.throws(() => match("abc\\", "abc"), SyntaxError);
});
