import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Database = PostgresJsDatabase<typeof schema>;

export interface DatabaseHandle {
  db: Database;
  sql: postgres.Sql;
  /** true when the database answers within `timeoutMs` (default 1 s). */
  ping(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

export interface DatabaseOptions {
  /** Pool size. */
  max?: number;
  /** Server-side statement_timeout for every statement on this pool (ms; 0 = none). */
  statementTimeoutMs?: number;
  /** Shown in pg_stat_activity, so a slow query can be traced to the pool that ran it. */
  applicationName?: string;
  /** search_path for every connection of this pool (DATABASE_SCHEMA). Unset = the server's default. */
  searchPath?: string;
}

export function createDatabase(url: string, opts: DatabaseOptions = {}): DatabaseHandle {
  const client = postgres(url, {
    max: opts.max ?? 10,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
    connection: {
      application_name: opts.applicationName ?? "routy",
      ...(opts.statementTimeoutMs ? { statement_timeout: opts.statementTimeoutMs } : {}),
      ...(opts.searchPath ? { search_path: opts.searchPath } : {}),
    },
  });
  const db = drizzle(client, { schema });
  return {
    db,
    sql: client,
    async ping(timeoutMs = 1_000) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
        return await Promise.race([client`select 1`.then(() => true as const), timeout]);
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      await client.end({ timeout: 5 });
    },
  };
}
