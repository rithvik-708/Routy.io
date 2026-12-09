import { test } from "node:test";
import assert from "node:assert/strict";
import { createQueue } from "../src/queue.mjs";

test("an item that fails once is retried", async () => {
  let calls = 0;
  const q = createQueue({ maxAttempts: 2, handler: async () => { if (++calls === 1) throw new Error("flaky"); } });
  q.push("a");
  assert.deepEqual(await q.drain(), { done: ["a"], failed: [] });
});
