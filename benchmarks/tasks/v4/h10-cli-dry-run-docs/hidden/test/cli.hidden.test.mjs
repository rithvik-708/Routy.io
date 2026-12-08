import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli.mjs";

const spy = () => {
  const calls = [];
  return { calls, fs: { copy: (a, b) => calls.push([a, b]) } };
};

test("--dry-run prefixes actions and copies nothing", () => {
  const s = spy();
  assert.deepEqual(run(["a", "b", "--dry-run"], s.fs), ["[dry-run] copy a -> b"]);
  assert.deepEqual(s.calls, []);
});

test("--dry-run combines with --verbose, in either order", () => {
  for (const argv of [["--dry-run", "a", "b", "--verbose"], ["a", "--verbose", "b", "--dry-run"]]) {
    const s = spy();
    assert.deepEqual(run(argv, s.fs), ["[dry-run] copy a -> b", "[dry-run] done"]);
    assert.deepEqual(s.calls, []);
  }
});

test("without --dry-run nothing changes", () => {
  const s = spy();
  assert.deepEqual(run(["a", "b"], s.fs), ["copy a -> b"]);
  assert.deepEqual(s.calls, [["a", "b"]]);
});
