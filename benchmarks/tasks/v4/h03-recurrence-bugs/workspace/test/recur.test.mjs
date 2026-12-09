import { test } from "node:test";
import assert from "node:assert/strict";
import { occurrences } from "../src/recur.mjs";

test("until is inclusive", () => {
  assert.deepEqual(occurrences("2026-03-02", { every: "week", until: "2026-03-16" }), ["2026-03-02", "2026-03-09", "2026-03-16"]);
});
