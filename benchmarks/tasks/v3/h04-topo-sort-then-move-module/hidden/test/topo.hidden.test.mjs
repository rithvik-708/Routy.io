import { test } from "node:test";
import assert from "node:assert/strict";
import { topoSort } from "../src/graph/topo.mjs";

test("no edges keeps the given order", () => {
  assert.deepEqual(topoSort(["z", "y", "x"], []), ["z", "y", "x"]);
  assert.deepEqual(topoSort([], []), []);
});

test("ready nodes are taken in nodes order", () => {
  assert.deepEqual(topoSort(["d", "c", "b", "a"], [["a", "d"], ["b", "d"]]), ["c", "b", "a", "d"]);
  assert.deepEqual(topoSort(["a", "b", "c", "d", "e"], [["e", "a"], ["d", "b"]]), ["c", "d", "b", "e", "a"]);
});

test("unknown nodes, first in edge order", () => {
  assert.throws(() => topoSort(["a", "b"], [["a", "b"], ["q", "a"], ["a", "r"]]), { message: "unknown node: q" });
  assert.throws(() => topoSort(["a"], [["a", "r"]]), { message: "unknown node: r" });
});

test("a cycle lists every node that could not be placed, in nodes order", () => {
  assert.throws(() => topoSort(["s", "c", "b", "a"], [["a", "b"], ["b", "c"], ["c", "a"]]), { message: "cycle among: c, b, a" });
  assert.throws(() => topoSort(["x", "y", "z", "w"], [["x", "y"], ["y", "x"], ["y", "z"], ["w", "x"]]), { message: "cycle among: x, y, z" });
});

test("duplicate edges are harmless", () => {
  assert.deepEqual(topoSort(["b", "a"], [["a", "b"], ["a", "b"]]), ["a", "b"]);
});
