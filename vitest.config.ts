import { defineConfig } from "vitest/config";

/**
 * Test files that use the shared Postgres test database (TEST_DATABASE_URL). They truncate
 * and read the same tables, so they run one file at a time. Every other file runs in
 * parallel. tests/unit/test-layout.test.ts fails if a file reads TEST_DATABASE_URL but is not
 * matched here: name such a file *persistence*.test.ts or *.pg.test.ts.
 */
export const POSTGRES_TEST_FILES = ["tests/**/*persistence*.test.ts", "tests/**/*.pg.test.ts"];

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 15_000,
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/setup-env.ts"],
    projects: [
      {
        extends: true,
        test: { name: "postgres", include: POSTGRES_TEST_FILES, fileParallelism: false },
      },
      {
        extends: true,
        test: { name: "parallel", include: ["tests/**/*.test.ts"], exclude: POSTGRES_TEST_FILES },
      },
    ],
  },
});
