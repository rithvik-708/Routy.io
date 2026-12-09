import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { POSTGRES_TEST_FILES } from "../../vitest.config.js";

// T-30: files run in parallel, except the ones on the shared Postgres test database. A file
// that reads TEST_DATABASE_URL but runs in the parallel project would truncate tables under
// another file's feet: this keeps the naming convention honest.

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".test.ts") ? [p] : [];
  });
/** How a test file reads the database URL (built so this file does not match itself). */
const USES_DB = ["process.env[", '"TEST_DATABASE_URL"]'].join("");
const isPostgresFile = (p: string) => /persistence[^/]*\.test\.ts$/.test(p) || p.endsWith(".pg.test.ts");

describe("test layout (T-30)", () => {
  it("the Postgres project globs are the ones this check mirrors", () => {
    expect(POSTGRES_TEST_FILES).toEqual(["tests/**/*persistence*.test.ts", "tests/**/*.pg.test.ts"]);
  });

  it("every test file that uses the Postgres test database runs in the serial Postgres project", () => {
    const offenders = files("tests").filter((p) => readFileSync(p, "utf8").includes(USES_DB) && !isPostgresFile(p));
    expect(offenders, "rename these to *.pg.test.ts (or *persistence*.test.ts)").toEqual([]);
  });

  it("no test sleeps for longer than 200 ms", () => {
    const long = files("tests").flatMap((p) =>
      [...readFileSync(p, "utf8").matchAll(/\bsleep\((\d[\d_]*)\)|setTimeout\(\w+, (\d[\d_]*)\)/g)]
        .map((m) => Number((m[1] ?? m[2])!.replace(/_/g, "")))
        .filter((ms) => ms > 200)
        .map((ms) => `${p}: ${ms} ms`),
    );
    expect(long).toEqual([]);
  });
});
