import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli.mjs";

test("copies and reports", () => {
  const calls = [];
  const fs = { copy: (a, b) => calls.push([a, b]) };
  assert.deepEqual(run(["a.txt", "b.txt", "--verbose"], fs), ["copy a.txt -> b.txt", "done"]);
  assert.deepEqual(calls, [["a.txt", "b.txt"]]);
});
