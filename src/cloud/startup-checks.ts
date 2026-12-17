import type postgres from "postgres";

/** What a pool was configured with; the startup check compares it with what the server reports. */
export interface PoolExpectation {
  /** Pool name for messages, e.g. "request-path". */
  name: string;
  sql: postgres.Sql;
  searchPath: string;
  /** Configured statement_timeout in ms; 0 = none configured, so not checked. */
  statementTimeoutMs: number;
}

/** "telemetry", '"$user", public' → ["telemetry"], ["$user", "public"]. */
export function parseSearchPath(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim().replace(/^"(.*)"$/, "$1"))
    .filter((s) => s.length > 0);
}

/**
 * The pooler (Supabase Supavisor) must pass connection parameters through. If search_path or
 * statement_timeout didn't take effect, the gateway would write to the wrong schema or run
 * unbounded queries, so it refuses to start. Returns a readable problem, or null.
 */
export async function checkPoolSettings(pool: PoolExpectation): Promise<string | null> {
  const [path] = await pool.sql<{ search_path: string }[]>`show search_path`;
  const actualPath = parseSearchPath(path?.search_path ?? "");
  if (actualPath.length !== 1 || actualPath[0] !== pool.searchPath) {
    return `the ${pool.name} pool's search_path is "${path?.search_path ?? ""}", expected "${pool.searchPath}": the connection pooler did not apply DATABASE_SCHEMA (fallback: alter role … set search_path = ${pool.searchPath})`;
  }
  if (pool.statementTimeoutMs > 0) {
    // pg_settings reports statement_timeout in ms, unlike `show`, which formats it ("15s").
    const [timeout] = await pool.sql<{ setting: string }[]>`select setting from pg_settings where name = 'statement_timeout'`;
    const actualMs = Number(timeout?.setting);
    if (actualMs !== pool.statementTimeoutMs) {
      return `the ${pool.name} pool's statement_timeout is ${timeout?.setting ?? "unknown"} ms, expected ${pool.statementTimeoutMs} ms: the connection pooler did not apply it (fallback: alter role … set statement_timeout = ${pool.statementTimeoutMs})`;
    }
  }
  return null;
}

export const CONTROL_SCHEMA_UNREADABLE =
  "control schema not found or not readable by this role; run C4.1 and the dashboard migrations";

/** The gateway reads tenants from the dashboard-owned control schema (contract C2, C4.3). */
export async function checkControlSchemaReadable(sql: postgres.Sql): Promise<string | null> {
  try {
    await sql`select 1 from control.api_keys limit 1`;
    return null;
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? `${CONTROL_SCHEMA_UNREADABLE} (Postgres error ${code})` : CONTROL_SCHEMA_UNREADABLE;
  }
}

/** Every cloud-mode database check; an empty list means the gateway may start. */
export async function runCloudStartupChecks(pools: readonly PoolExpectation[]): Promise<string[]> {
  const problems: string[] = [];
  for (const pool of pools) {
    const problem = await checkPoolSettings(pool);
    if (problem) problems.push(problem);
  }
  const first = pools[0];
  if (first) {
    const problem = await checkControlSchemaReadable(first.sql);
    if (problem) problems.push(problem);
  }
  return problems;
}
