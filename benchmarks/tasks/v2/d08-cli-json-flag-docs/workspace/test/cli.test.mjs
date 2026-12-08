import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli.mjs";

test("default output", () => assert.equal(run(["one two\nthree"]), "2 3 13"));
test("--lines", () => assert.equal(run(["--lines", "a\nb\nc"]), "3"));
test("--words", () => assert.equal(run(["--words", "a b  c"]), "3"));
test("unknown option", () => assert.throws(() => run(["--nope", "x"]), { message: "unknown option: --nope" }));
