// Hidden tests for the medium task. Copied next to the agent's workspace after the run; never shown to the agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLimiter } from "../src/limiter.js";

const clock = (start = 1_000) => {
  const c = { t: start, now: () => c.t };
  return c;
};

test("allows up to limit hits, then refuses", () => {
  const c = clock();
  const l = createLimiter({ limit: 2, windowMs: 100, now: c.now });
  assert.equal(l.tryAcquire("a"), true);
  assert.equal(l.tryAcquire("a"), true);
  assert.equal(l.tryAcquire("a"), false);
});

test("a hit stops counting at exactly t + windowMs", () => {
  const c = clock();
  const l = createLimiter({ limit: 1, windowMs: 100, now: c.now });
  assert.equal(l.tryAcquire("a"), true);
  c.t += 99;
  assert.equal(l.tryAcquire("a"), false);
  c.t += 1;
  assert.equal(l.tryAcquire("a"), true);
});

test("the window slides: old hits expire one by one", () => {
  const c = clock();
  const l = createLimiter({ limit: 2, windowMs: 100, now: c.now });
  l.tryAcquire("a");
  c.t += 50;
  l.tryAcquire("a");
  c.t += 50;
  assert.equal(l.remaining("a"), 1);
  assert.equal(l.tryAcquire("a"), true);
  assert.equal(l.tryAcquire("a"), false);
});

test("keys are independent", () => {
  const c = clock();
  const l = createLimiter({ limit: 1, windowMs: 100, now: c.now });
  assert.equal(l.tryAcquire("a"), true);
  assert.equal(l.tryAcquire("b"), true);
  assert.equal(l.tryAcquire("a"), false);
});

test("a refused attempt records nothing", () => {
  const c = clock();
  const l = createLimiter({ limit: 1, windowMs: 100, now: c.now });
  l.tryAcquire("a");
  c.t += 60;
  assert.equal(l.tryAcquire("a"), false);
  c.t += 40;
  assert.equal(l.tryAcquire("a"), true);
});

test("remaining does not record a hit, and is limit for an unknown key", () => {
  const c = clock();
  const l = createLimiter({ limit: 3, windowMs: 100, now: c.now });
  assert.equal(l.remaining("x"), 3);
  l.tryAcquire("x");
  assert.equal(l.remaining("x"), 2);
  assert.equal(l.remaining("x"), 2);
});

test("retryAfter is 0 when allowed, else the time until the oldest hit expires", () => {
  const c = clock();
  const l = createLimiter({ limit: 2, windowMs: 100, now: c.now });
  assert.equal(l.retryAfter("a"), 0);
  l.tryAcquire("a");
  c.t += 30;
  l.tryAcquire("a");
  c.t += 10;
  assert.equal(l.retryAfter("a"), 60);
  c.t += 60;
  assert.equal(l.retryAfter("a"), 0);
});

test("reset forgets one key or all keys", () => {
  const c = clock();
  const l = createLimiter({ limit: 1, windowMs: 100, now: c.now });
  l.tryAcquire("a");
  l.tryAcquire("b");
  l.reset("a");
  assert.equal(l.tryAcquire("a"), true);
  assert.equal(l.tryAcquire("b"), false);
  l.reset();
  assert.equal(l.tryAcquire("b"), true);
});

test("size counts only keys with hits that still count", () => {
  const c = clock();
  const l = createLimiter({ limit: 5, windowMs: 100, now: c.now });
  l.tryAcquire("a");
  c.t += 50;
  l.tryAcquire("b");
  assert.equal(l.size(), 2);
  c.t += 50;
  assert.equal(l.size(), 1);
  c.t += 50;
  assert.equal(l.size(), 0);
});

test("defaults the clock to Date.now", () => {
  const l = createLimiter({ limit: 1, windowMs: 60_000 });
  assert.equal(l.tryAcquire("a"), true);
  assert.equal(l.tryAcquire("a"), false);
  assert.ok(l.retryAfter("a") > 59_000);
});

test("rejects invalid options with a RangeError naming the option", () => {
  for (const bad of [{ windowMs: 10 }, { limit: 0, windowMs: 10 }, { limit: 1.5, windowMs: 10 }]) {
    assert.throws(() => createLimiter(bad), (e) => e instanceof RangeError && /limit/.test(e.message));
  }
  for (const bad of [{ limit: 1 }, { limit: 1, windowMs: 0 }, { limit: 1, windowMs: "10" }]) {
    assert.throws(() => createLimiter(bad), (e) => e instanceof RangeError && /windowMs/.test(e.message));
  }
  assert.throws(() => createLimiter({ limit: 1, windowMs: 10, now: 5 }), TypeError);
});

test("rejects keys that are not non-empty strings", () => {
  const l = createLimiter({ limit: 1, windowMs: 10 });
  for (const method of ["tryAcquire", "remaining", "retryAfter"]) {
    assert.throws(() => l[method](""), TypeError);
    assert.throws(() => l[method](7), TypeError);
  }
});
