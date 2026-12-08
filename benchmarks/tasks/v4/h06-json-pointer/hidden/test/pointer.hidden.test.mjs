import { test } from "node:test";
import assert from "node:assert/strict";
import { getPointer, setPointer } from "../src/pointer.mjs";

const doc = { foo: ["bar", "baz"], "": 0, "a/b": 1, "m~n": 2, " ": 7, nested: { list: [{ x: 1 }] } };

test("RFC 6901 examples", () => {
  assert.equal(getPointer(doc, ""), doc);
  assert.deepEqual(getPointer(doc, "/foo"), ["bar", "baz"]);
  assert.equal(getPointer(doc, "/foo/0"), "bar");
  assert.equal(getPointer(doc, "/"), 0);
  assert.equal(getPointer(doc, "/a~1b"), 1);
  assert.equal(getPointer(doc, "/m~0n"), 2);
  assert.equal(getPointer(doc, "/ "), 7);
  assert.equal(getPointer({ "~1": "x" }, "/~01"), "x");
});

test("not found and invalid pointers", () => {
  assert.throws(() => getPointer(doc, "/missing"), { message: "not found: /missing" });
  assert.throws(() => getPointer(doc, "/foo/2"), { message: "not found: /foo/2" });
  assert.throws(() => getPointer(doc, "/foo/01"), { message: "not found: /foo/01" });
  assert.throws(() => getPointer(doc, "/foo/-"), { message: "not found: /foo/-" });
  assert.throws(() => getPointer(doc, "/foo/0/x"), { message: "not found: /foo/0/x" });
  assert.throws(() => getPointer({ a: 1 }, "/toString"), { message: "not found: /toString" });
  assert.throws(() => getPointer(doc, "foo"), { message: "invalid pointer: foo" });
  assert.throws(() => getPointer(doc, "/a~2b"), { message: "invalid pointer: /a~2b" });
});

test("set returns a new document and never mutates the input", () => {
  const before = JSON.stringify(doc);
  const out = setPointer(doc, "/nested/list/0/x", 5);
  assert.equal(out.nested.list[0].x, 5);
  assert.equal(JSON.stringify(doc), before);
  assert.notEqual(out.nested, doc.nested);
  assert.equal(out.foo, doc.foo); // untouched branches may be shared
});

test("set creates object keys, replaces indexes, appends with -", () => {
  assert.deepEqual(setPointer({ a: {} }, "/a/new", true), { a: { new: true } });
  assert.deepEqual(setPointer([1, 2], "/1", 9), [1, 9]);
  assert.deepEqual(setPointer({ l: [1] }, "/l/-", 2), { l: [1, 2] });
  assert.deepEqual(setPointer({ "a/b": 1 }, "/a~1b", 3), { "a/b": 3 });
  assert.equal(setPointer({ a: 1 }, "", "whole"), "whole");
});

test("set errors", () => {
  assert.throws(() => setPointer({ a: {} }, "/b/c", 1), { message: "not found: /b/c" });
  assert.throws(() => setPointer([1], "/5", 1), { message: "not found: /5" });
  assert.throws(() => setPointer([1], "/1", 1), { message: "not found: /1" });
  assert.throws(() => setPointer({}, "x", 1), { message: "invalid pointer: x" });
});
