import { test } from "node:test";
import assert from "node:assert/strict";
import { Emitter } from "../src/emitter.mjs";

test("off during emit does not skip later listeners of that emit", () => {
  const e = new Emitter();
  const got = [];
  let offB;
  e.on("x", () => { got.push("a"); offB(); });
  offB = e.on("x", () => got.push("b"));
  e.on("x", () => got.push("c"));
  e.emit("x");
  assert.deepEqual(got, ["a", "b", "c"]);
  got.length = 0;
  e.emit("x");
  assert.deepEqual(got, ["a", "c"]);
});
test("listeners added during emit run from the next emit", () => {
  const e = new Emitter();
  const got = [];
  e.on("x", () => { got.push("a"); e.on("x", () => got.push("late")); });
  e.emit("x");
  assert.deepEqual(got, ["a"]);
});
test("off(original) removes a once listener; counts", () => {
  const e = new Emitter();
  const fn = () => assert.fail("must not run");
  e.once("x", fn);
  assert.equal(e.listenerCount("x"), 1);
  e.off("x", fn);
  assert.equal(e.listenerCount("x"), 0);
  assert.equal(e.emit("x"), false);
});
test("once listener that throws is still removed", () => {
  const e = new Emitter();
  e.once("x", () => { throw new Error("boom"); });
  assert.throws(() => e.emit("x"), { message: "boom" });
  assert.equal(e.listenerCount("x"), 0);
});
test("the same function registered twice fires twice", () => {
  const e = new Emitter();
  let n = 0;
  const f = () => n++;
  e.on("x", f);
  e.on("x", f);
  e.emit("x");
  assert.equal(n, 2);
});
