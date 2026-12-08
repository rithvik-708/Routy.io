import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";

test("cacheTtlSeconds default and override", () => {
  assert.deepEqual(loadConfig({}), { port: 8080, logLevel: "info", cacheTtlSeconds: 300 });
  assert.equal(loadConfig({ CACHE_TTL_SECONDS: "60" }).cacheTtlSeconds, 60);
});
test("cacheTtlSeconds validation", () => {
  for (const v of ["0", "-5", "1.5", "abc", ""]) {
    assert.throws(() => loadConfig({ CACHE_TTL_SECONDS: v }), { message: "CACHE_TTL_SECONDS must be a positive integer" }, v);
  }
});
