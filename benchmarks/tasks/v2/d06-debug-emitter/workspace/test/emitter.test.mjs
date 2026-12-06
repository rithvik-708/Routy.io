import { test } from "node:test";
import assert from "node:assert/strict";
import { Emitter } from "../src/emitter.mjs";

test("on and emit", () => {
  const e = new Emitter();
  const got = [];
  e.on("x", (v) => got.push(v));
  assert.equal(e.emit("x", 1), true);
  assert.deepEqual(got, [1]);
});

test("several once listeners all fire exactly once", () => {
  const e = new Emitter();
  const got = [];
  e.once("x", () => got.push("a"));
  e.once("x", () => got.push("b"));
  e.once("x", () => got.push("c"));
  e.emit("x");
  e.emit("x");
  assert.deepEqual(got, ["a", "b", "c"]);
});
