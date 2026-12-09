import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuery } from "../src/query.mjs";

test("no leading ?, empty pairs and empty input", () => {
  assert.deepEqual(parseQuery("a=1&&b=2&"), { a: "1", b: "2" });
  assert.deepEqual(parseQuery(""), {});
  assert.deepEqual(parseQuery("?"), {});
});

test("a pair without = is an empty value; only the first = splits", () => {
  assert.deepEqual(parseQuery("flag&x=a=b"), { flag: "", x: "a=b" });
});

test("decoding: + is a space, then percent-decoding", () => {
  assert.deepEqual(parseQuery("q=red+shoes&n=caf%C3%A9&p=%2B1"), { q: "red shoes", n: "café", p: "+1" });
  assert.deepEqual(parseQuery("a%20b=c"), { "a b": "c" });
});

test("invalid percent-encoding skips the pair; an empty key is skipped", () => {
  assert.deepEqual(parseQuery("bad=%E0%A4%A&ok=1&%zz=2&=3"), { ok: "1" });
});

test("repeated keys collect values in order", () => {
  assert.deepEqual(parseQuery("a=1&a=2&a=3&b=x"), { a: ["1", "2", "3"], b: "x" });
});

test("key[] is always an array", () => {
  assert.deepEqual(parseQuery("t[]=x"), { t: ["x"] });
  assert.deepEqual(parseQuery("t[]=x&t[]=y"), { t: ["x", "y"] });
});

test("key[sub] nests one level; a repeated sub keeps the last value", () => {
  assert.deepEqual(parseQuery("f[size]=9&f[color]=red&f[size]=10"), { f: { size: "10", color: "red" } });
});

test("dangerous keys are skipped at both levels", () => {
  const r = parseQuery("__proto__=x&constructor=y&a[__proto__]=z&prototype[q]=1&ok=1");
  assert.deepEqual(r, { ok: "1" });
  assert.equal({}.x, undefined);
});
