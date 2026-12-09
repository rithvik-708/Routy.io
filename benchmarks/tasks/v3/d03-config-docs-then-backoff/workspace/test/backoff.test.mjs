import { test } from "node:test";
import assert from "node:assert/strict";
import { retryDelay } from "../src/backoff.mjs";

test("first retry with random 0 waits 0 ms", () => {
  assert.equal(retryDelay(1, { random: () => 0 }), 0);
});
