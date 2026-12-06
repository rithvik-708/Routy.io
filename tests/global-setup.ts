import { existsSync } from "node:fs";
import { runMigrations } from "../src/database/migrate.js";

/** Migrate the test database once per run, if one is configured. */
export default async function setup(): Promise<void> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const url = process.env["TEST_DATABASE_URL"];
  if (!url) {
    console.warn("[tests] TEST_DATABASE_URL not set: Postgres telemetry persistence tests will be skipped.");
    return;
  }
  await runMigrations(url);
}
