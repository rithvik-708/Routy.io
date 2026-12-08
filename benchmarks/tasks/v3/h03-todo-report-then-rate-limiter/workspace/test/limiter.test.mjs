import { test } from "node:test";
import assert from "node:assert/strict";
import { createLimiter } from "../src/limiter.mjs";

test("a full bucket allows capacity requests", () => {
  const l = createLimiter({ capacity: 2, refillPerSec: 1, now: () => 0 });
  assert.equal(l.tryRemove(), true);
  assert.equal(l.tryRemove(), true);
  assert.equal(l.tryRemove(), false);
});
