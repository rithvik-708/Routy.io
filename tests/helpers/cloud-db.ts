import { readFileSync } from "node:fs";
import postgres from "postgres";
import { createDatabase, type DatabaseHandle } from "../../src/database/client.js";
import { runMigrations } from "../../src/database/migrate.js";

/**
 * A fresh database as Routy Cloud has it: the contract bootstrap (C4.1) as the superuser, the
 * control schema (C4.2) as routy_dashboard, the gateway's migrations as routy_gateway. Tests
 * then run as those roles, so a missing grant fails here and not in production.
 */

// Fixed, non-secret test passwords set by bootstrap-test.sql.
const ROLES = {
  gateway: { user: "routy_gateway", password: "routy_gateway_test" },
  dashboard: { user: "routy_dashboard", password: "routy_dashboard_test" },
};

export const databaseUrl = (base: string, database: string, role?: keyof typeof ROLES): string => {
  const u = new URL(base);
  u.pathname = `/${database}`;
  if (role) {
    u.username = ROLES[role].user;
    u.password = ROLES[role].password;
  }
  return u.toString();
};

export interface CloudDatabase {
  gatewayUrl: string;
  /** routy_gateway, search_path telemetry: what the gateway itself uses. */
  gateway: DatabaseHandle;
  /** routy_dashboard: owns the control schema. */
  dashboard: postgres.Sql;
  close: () => Promise<void>;
}

export async function createCloudDatabase(base: string, name: string): Promise<CloudDatabase> {
  const server = postgres(databaseUrl(base, "postgres"), { max: 1, onnotice: () => {} });
  try {
    await server.unsafe(`drop database if exists ${name} with (force)`);
    await server.unsafe(`create database ${name}`);
  } finally {
    await server.end({ timeout: 5 });
  }
  const admin = postgres(databaseUrl(base, name), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(readFileSync("tests/fixtures/bootstrap-test.sql", "utf8")).simple();
  } finally {
    await admin.end({ timeout: 5 });
  }
  const dashboard = postgres(databaseUrl(base, name, "dashboard"), { max: 2, onnotice: () => {} });
  await dashboard.unsafe(readFileSync("tests/fixtures/control-schema.sql", "utf8")).simple();
  const gatewayUrl = databaseUrl(base, name, "gateway");
  await runMigrations(gatewayUrl, { searchPath: "telemetry" });
  const gateway = createDatabase(gatewayUrl, { max: 3, searchPath: "telemetry" });
  return {
    gatewayUrl,
    gateway,
    dashboard,
    close: async () => {
      await Promise.all([gateway.close(), dashboard.end({ timeout: 5 })]);
    },
  };
}
