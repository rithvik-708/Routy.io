import { test } from "node:test";
import assert from "node:assert/strict";
import { runCleanup } from "../src/jobs/cleanup.mjs";
import { runDigest } from "../src/jobs/digest.mjs";
import { runExport } from "../src/jobs/export.mjs";
import { runImport } from "../src/jobs/import.mjs";
import { runReindex } from "../src/jobs/reindex.mjs";
import { runRotate } from "../src/jobs/rotate.mjs";
import { runSync } from "../src/jobs/sync.mjs";

test("every job counts its items", () => {
  for (const run of [runCleanup, runDigest, runExport, runImport, runReindex, runRotate, runSync]) assert.equal(run([1, 0, 2, null]), 2);
});
