// Container entrypoint: apply pending database migrations, then start the gateway.
// Migrations are idempotent, so this is safe on every start.
import { runMigrations } from "../dist/database/migrate.js";

if ((process.env.TELEMETRY_SINK ?? "postgres") === "postgres") {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set (TELEMETRY_SINK=postgres needs a database).");
    process.exit(1);
  }
  try {
    // DATABASE_SCHEMA (cloud mode: telemetry) puts the gateway's tables in that schema.
    const schema = process.env.DATABASE_SCHEMA?.trim();
    await runMigrations(url, schema ? { searchPath: schema } : {});
    console.log("Database migrations applied.");
  } catch (err) {
    console.error(`Database migration failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

await import("../dist/server.js");
