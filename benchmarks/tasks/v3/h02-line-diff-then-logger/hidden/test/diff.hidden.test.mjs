import { test } from "node:test";
import assert from "node:assert/strict";
import { diffLines } from "../src/diff.mjs";

const fmt = (ops) => ops.map((o) => (o.op === "equal" ? " " : o.op === "delete" ? "-" : "+") + o.line).join("|");

test("empty inputs", () => {
  assert.deepEqual(diffLines("", ""), []);
  assert.equal(fmt(diffLines("", "x\ny")), "+x|+y");
  assert.equal(fmt(diffLines("x\ny", "")), "-x|-y");
});

test("a changed line deletes before it inserts", () => {
  assert.equal(fmt(diffLines("a\nb\nc", "a\nB\nc")), " a|-b|+B| c");
});

test("insertions and deletions around common lines", () => {
  assert.equal(fmt(diffLines("a\nb\nc\nd", "b\nc\nx\nd\ny")), "-a| b| c|+x| d|+y");
});

test("minimality: the common subsequence is a longest one", () => {
  const ops = diffLines("x\na\nb\nc\ny", "a\nb\nz\nc");
  assert.equal(ops.filter((o) => o.op === "equal").length, 3);
  assert.equal(fmt(ops), "-x| a| b|+z| c|-y");
});

test("the documented tie-break decides between equally short diffs", () => {
  assert.equal(fmt(diffLines("a\nb", "b\na")), "-a| b|+a");
  assert.equal(fmt(diffLines("p\nq", "q\np\nq")), "+q| p| q");
});

test("ops rebuild both inputs", () => {
  const a = "one\ntwo\nthree\nfour\nfive";
  const b = "zero\ntwo\nthree\n3.5\nfive\nsix";
  const ops = diffLines(a, b);
  assert.equal(ops.filter((o) => o.op !== "insert").map((o) => o.line).join("\n"), a);
  assert.equal(ops.filter((o) => o.op !== "delete").map((o) => o.line).join("\n"), b);
});
