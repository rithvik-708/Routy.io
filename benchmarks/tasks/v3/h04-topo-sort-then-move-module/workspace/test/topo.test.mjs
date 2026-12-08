import { test } from "node:test";
import assert from "node:assert/strict";
import { topoSort } from "../src/graph/topo.mjs";

test("a chain", () => {
  assert.deepEqual(topoSort(["c", "b", "a"], [["a", "b"], ["b", "c"]]), ["a", "b", "c"]);
});
