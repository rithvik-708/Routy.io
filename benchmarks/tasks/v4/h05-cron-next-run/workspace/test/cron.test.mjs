import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRun } from "../src/cron.mjs";

test("every 15 minutes", () => {
  assert.equal(nextRun("*/15 * * * *", "2026-03-04T10:07:30Z"), "2026-03-04T10:15:00.000Z");
});
