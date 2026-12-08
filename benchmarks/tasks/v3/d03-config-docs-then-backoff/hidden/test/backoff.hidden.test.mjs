import { test } from "node:test";
import assert from "node:assert/strict";
import { retryDelay } from "../src/backoff.mjs";

const top = () => 0.999999;

test("the exponential ceiling doubles and is capped", () => {
  assert.equal(retryDelay(1, { random: top }), 100);
  assert.equal(retryDelay(2, { random: top }), 200);
  assert.equal(retryDelay(5, { random: top }), 1600);
  assert.equal(retryDelay(30, { random: top }), 10000);
  assert.equal(retryDelay(3, { random: top, baseMs: 50, maxMs: 120 }), 120);
});

test("full jitter stays within 0..ceiling", () => {
  assert.equal(retryDelay(4, { random: () => 0.5 }), 400);
  assert.equal(retryDelay(4, { random: () => 0 }), 0);
});

test("attempt must be a positive integer", () => {
  for (const bad of [0, -1, 1.5, Number.NaN, "2"]) assert.throws(() => retryDelay(bad), RangeError);
});

test("Retry-After in seconds raises the delay, but never above maxMs", () => {
  assert.equal(retryDelay(1, { random: () => 0, retryAfter: "3" }), 3000);
  assert.equal(retryDelay(1, { random: () => 0, retryAfter: "3", maxMs: 2000 }), 2000);
  assert.equal(retryDelay(5, { random: top, retryAfter: "1" }), 1600);
});

test("Retry-After as an HTTP date counts from now(), at least 0", () => {
  const now = () => Date.parse("2026-01-01T00:00:00Z");
  assert.equal(retryDelay(1, { random: () => 0, now, retryAfter: "Thu, 01 Jan 2026 00:00:04 GMT" }), 4000);
  assert.equal(retryDelay(1, { random: () => 0, now, retryAfter: "Wed, 31 Dec 2025 23:59:00 GMT" }), 0);
});

test("an invalid Retry-After is ignored", () => {
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "soon" }), 100);
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "-5" }), 100);
  // Date.parse accepts these, but they are not HTTP dates.
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "1.5", now: () => 0 }), 100);
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: "2027-01-01", now: () => 0 }), 100);
  assert.equal(retryDelay(2, { random: () => 0.5, retryAfter: undefined }), 100);
});
