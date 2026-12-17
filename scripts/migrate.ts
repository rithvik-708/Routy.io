import { runMigrations } from "../src/database/migrate.js";

const url = process.argv[2] ?? process.env["DATABASE_URL"];
if (!url) {
  console.error("DATABASE_URL is not set (or pass a connection URL as the first argument).");
  process.exit(1);
}

try {
  const schema = process.env["DATABASE_SCHEMA"]?.trim();
  await runMigrations(url, schema ? { searchPath: schema } : {});
  console.log(`Migrations applied to ${new URL(url).pathname.slice(1) || "(default database)"}.`);
} catch (err) {
  console.error("Migration failed:", (err as Error).message);
  process.exit(1);
}
