import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = (l) => JSON.parse(readFileSync(new URL(`../locales/${l}.json`, import.meta.url), "utf8"));

for (const l of ["fr", "de", "es"]) {
  test(`${l} has exactly the English keys, in order`, () => {
    assert.deepEqual(Object.keys(load(l)), Object.keys(load("en")));
  });
}
