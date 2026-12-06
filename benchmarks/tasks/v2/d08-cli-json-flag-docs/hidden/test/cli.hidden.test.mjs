import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli.mjs";

test("--json", () => assert.deepEqual(JSON.parse(run(["--json", "one two\nthree"])), { lines: 2, words: 3, chars: 13 }));
test("--json key order", () => assert.equal(run(["--json", "a"]), '{"lines":1,"words":1,"chars":1}'));
test("--json with --lines / --words", () => {
  assert.equal(run(["--json", "--lines", "a\nb"]), '{"lines":2}');
  assert.equal(run(["--words", "--json", "a b"]), '{"words":2}');
});
test("still rejects unknown options", () => assert.throws(() => run(["--json", "--x", "a"]), { message: "unknown option: --x" }));
