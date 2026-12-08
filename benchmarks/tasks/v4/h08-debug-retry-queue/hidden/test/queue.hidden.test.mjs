import { test } from "node:test";
import assert from "node:assert/strict";
import { createQueue } from "../src/queue.mjs";

test("retries go to the back of the queue; done is in success order", async () => {
  const seen = [];
  const q = createQueue({
    handler: async (item, attempt) => {
      seen.push(`${item}${attempt}`);
      if (item === "a" && attempt === 1) throw new Error("x");
    },
  });
  q.push("a");
  q.push("b");
  assert.deepEqual(await q.drain(), { done: ["b", "a"], failed: [] });
  assert.deepEqual(seen, ["a1", "b1", "a2"]);
});

test("an item that always throws fails after exactly maxAttempts attempts, with the message", async () => {
  let calls = 0;
  const q = createQueue({ maxAttempts: 3, handler: async () => { calls++; throw new Error("boom"); } });
  q.push("x");
  assert.deepEqual(await q.drain(), { done: [], failed: [{ item: "x", error: "boom", attempts: 3 }] });
  assert.equal(calls, 3);
});

test("maxAttempts 1 never retries", async () => {
  const q = createQueue({ maxAttempts: 1, handler: async () => { throw new Error("no"); } });
  q.push(1);
  assert.deepEqual(await q.drain(), { done: [], failed: [{ item: 1, error: "no", attempts: 1 }] });
});

test("items pushed while draining are processed in the same drain", async () => {
  const q = createQueue({ handler: async (item) => { if (item === "parent") q.push("child"); } });
  q.push("parent");
  assert.deepEqual(await q.drain(), { done: ["parent", "child"], failed: [] });
});
