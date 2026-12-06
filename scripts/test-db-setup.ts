/**
 * Creates the development and test databases named in DATABASE_URL and
 * TEST_DATABASE_URL (if missing) and applies migrations to both.
 * Connects to the server's "postgres" maintenance database to issue CREATE DATABASE.
 */
import postgres from "postgres";
import { runMigrations } from "../src/database/migrate.js";

async function ensureDatabase(url: string): Promise<void> {
  const target = new URL(url);
  const name = decodeURIComponent(target.pathname.slice(1));
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`Refusing to create database with unusual name '${name}'`);
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const sql = postgres(admin.toString(), { max: 1, onnotice: () => {} });
  try {
    const rows = await sql`select 1 from pg_database where datname = ${name}`;
    if (rows.length === 0) {
      await sql.unsafe(`create database "${name}"`);
      console.log(`Created database ${name}.`);
    } else {
      console.log(`Database ${name} already exists.`);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
  await runMigrations(url);
  console.log(`Migrations applied to ${name}.`);
}

const urls = [process.env["DATABASE_URL"], process.env["TEST_DATABASE_URL"]].filter((u): u is string => !!u);
if (urls.length === 0) {
  console.error("Set DATABASE_URL and/or TEST_DATABASE_URL in .env first.");
  process.exit(1);
}
try {
  for (const url of urls) await ensureDatabase(url);
} catch (err) {
  console.error("Database setup failed:", (err as Error).message);
  process.exit(1);
}
