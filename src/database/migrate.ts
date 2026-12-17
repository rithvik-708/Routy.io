import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDatabase } from "./client.js";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Session-level advisory lock that serialises migrations when several instances start at once (Cloud Run). */
export const MIGRATION_LOCK_SQL = "select pg_advisory_lock(hashtext('routy_gateway_migrations'))";
const MIGRATION_UNLOCK_SQL = "select pg_advisory_unlock(hashtext('routy_gateway_migrations'))";

export interface MigrationOptions {
  /** search_path for the migration connection (DATABASE_SCHEMA), so unqualified tables land in that schema. */
  searchPath?: string;
}

/**
 * Apply all pending SQL migrations in ./drizzle to the given database. Holds an advisory lock for
 * the whole run: a second instance waits, then finds nothing left to apply.
 */
export async function runMigrations(url: string, opts: MigrationOptions = {}): Promise<void> {
  // One connection only: the advisory lock is per session, so the lock, the migrations and the
  // unlock must all run on the same connection.
  const handle = createDatabase(url, { max: 1, ...(opts.searchPath ? { searchPath: opts.searchPath } : {}) });
  try {
    await handle.sql.unsafe(MIGRATION_LOCK_SQL);
    try {
      await migrate(handle.db, { migrationsFolder: MIGRATIONS_FOLDER });
    } finally {
      // Closing the connection releases the lock too, so a failed unlock must not hide a migration error.
      await handle.sql.unsafe(MIGRATION_UNLOCK_SQL).catch(() => {});
    }
  } finally {
    await handle.close();
  }
}
