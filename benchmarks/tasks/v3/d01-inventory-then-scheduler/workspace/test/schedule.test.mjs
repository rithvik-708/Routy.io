import { test } from "node:test";
import assert from "node:assert/strict";
import { schedule } from "../src/jobs/schedule.mjs";

test("a chain starts each job when the previous one finishes", () => {
  const r = schedule([
    { id: "build", duration: 5, after: [] },
    { id: "test", duration: 3, after: ["build"] },
  ]);
  assert.deepEqual(r, { starts: { build: 0, test: 5 }, makespan: 8 });
});
