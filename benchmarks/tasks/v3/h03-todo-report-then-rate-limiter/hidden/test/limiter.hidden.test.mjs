import { test } from "node:test";
import assert from "node:assert/strict";
import { createLimiter } from "../src/limiter.mjs";

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms), set: (ms) => (t = ms) };
}

test("refills continuously, with fractions, up to capacity", () => {
  const c = clock();
  const l = createLimiter({ capacity: 5, refillPerSec: 2, now: c.now });
  assert.equal(l.tryRemove(5), true);
  assert.equal(l.available(), 0);
  c.advance(250);
  assert.equal(l.available(), 0);
  c.advance(250);
  assert.equal(l.available(), 1);
  c.advance(10_000);
  assert.equal(l.available(), 5);
});

test("a request larger than what is available removes nothing", () => {
  const c = clock();
  const l = createLimiter({ capacity: 3, refillPerSec: 1, now: c.now });
  assert.equal(l.tryRemove(2), true);
  assert.equal(l.tryRemove(2), false);
  assert.equal(l.available(), 1);
  assert.equal(l.tryRemove(4), false);
  assert.equal(l.available(), 1);
});

test("fractional tokens accumulate across calls", () => {
  const c = clock();
  const l = createLimiter({ capacity: 1, refillPerSec: 0.5, now: c.now });
  assert.equal(l.tryRemove(), true);
  c.advance(1000);
  assert.equal(l.tryRemove(), false);
  c.advance(1000);
  assert.equal(l.tryRemove(), true);
});

test("a clock going backwards adds nothing", () => {
  const c = clock(10_000);
  const l = createLimiter({ capacity: 2, refillPerSec: 1, now: c.now });
  l.tryRemove(2);
  c.set(5_000);
  assert.equal(l.available(), 0);
  c.set(10_500);
  assert.equal(l.available(), 0);
  c.set(11_000);
  assert.equal(l.available(), 1);
});

test("validation", () => {
  for (const bad of [{ capacity: 0, refillPerSec: 1 }, { capacity: 1.5, refillPerSec: 1 }, { capacity: 2, refillPerSec: 0 }, { capacity: 2, refillPerSec: -1 }]) {
    assert.throws(() => createLimiter(bad), { name: "RangeError", message: "invalid limiter options" });
  }
  const l = createLimiter({ capacity: 2, refillPerSec: 1, now: () => 0 });
  for (const n of [0, -1, 1.5]) assert.throws(() => l.tryRemove(n), { name: "RangeError", message: "invalid token count" });
});
