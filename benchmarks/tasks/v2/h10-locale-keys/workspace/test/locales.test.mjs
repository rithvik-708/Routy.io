import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const dir = new URL("../locales/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();

test("ten locale files with identical key sets", () => {
  assert.equal(files.length, 10);
  const keys = files.map((f) => Object.keys(JSON.parse(readFileSync(new URL(f, dir), "utf8"))).sort().join(","));
  assert.equal(new Set(keys).size, 1, "all locales must define the same keys");
});
