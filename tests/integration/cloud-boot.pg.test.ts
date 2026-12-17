import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createDatabase } from "../../src/database/client.js";
import { runMigrations } from "../../src/database/migrate.js";
import { checkControlSchemaReadable, CONTROL_SCHEMA_UNREADABLE, runCloudStartupChecks } from "../../src/cloud/startup-checks.js";

/**
 * GW-0 done-when: "cloud mode boots against a DB with C4.1 + C4.2 applied". A fresh database
 * gets the contract bootstrap (tests/fixtures/bootstrap-test.sql) as the superuser and the
 * control schema (tests/fixtures/control-schema.sql) as routy_dashboard, as the dashboard's
 * migration 0000 would. Everything the gateway does then runs as routy_gateway, so a missing
 * grant fails here, not in production.
 */
const url = process.env["TEST_DATABASE_URL"];
const CLOUD_DB = "routy_cloud_boot_test";
// Fixed, non-secret test passwords set by bootstrap-test.sql.
const GATEWAY = { user: "routy_gateway", password: "routy_gateway_test" };
const DASHBOARD = { user: "routy_dashboard", password: "routy_dashboard_test" };

const withDb = (base: string, db: string, as?: { user: string; password: string }): string => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  if (as) {
    u.username = as.user;
    u.password = as.password;
  }
  return u.toString();
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });

/** A cloud-mode env for the real server process (no inherited .env or secrets). */
const cloudEnv = (databaseUrl: string, port: number): Record<string, string> => ({
  PATH: process.env["PATH"] ?? "",
  NODE_ENV: "test",
  ROUTY_MODE: "cloud",
  HOST: "127.0.0.1",
  PORT: String(port),
  DATABASE_URL: databaseUrl,
  DATABASE_SCHEMA: "telemetry",
  ROUTY_INTERNAL_TOKEN: "i".repeat(40),
  ROUTY_CREDENTIALS_KEY_V1: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
  ROUTY_DASHBOARD_URL: "http://127.0.0.1:3000",
  LOG_LEVEL: "info",
});

interface Started {
  output: () => string;
  exited: Promise<number | null>;
  stop: () => Promise<void>;
}

/** Start src/server.ts and resolve once it logs `waitFor` or exits. */
function startServer(env: Record<string, string>, waitFor: string): Promise<Started> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const started: Started = {
    output: () => out,
    exited,
    stop: async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      await exited;
    },
  };
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes(waitFor)) resolve(started);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    void exited.then(() => resolve(started));
  });
}

describe.skipIf(!url)("cloud mode boots against the contract schema (GW-0)", () => {
  let admin: postgres.Sql;

  beforeAll(async () => {
    const server = postgres(withDb(url!, "postgres"), { max: 1, onnotice: () => {} });
    try {
      await server.unsafe(`drop database if exists ${CLOUD_DB} with (force)`);
      await server.unsafe(`create database ${CLOUD_DB}`);
    } finally {
      await server.end({ timeout: 5 });
    }
    admin = postgres(withDb(url!, CLOUD_DB), { max: 1, onnotice: () => {} });
    await admin.unsafe(readFileSync("tests/fixtures/bootstrap-test.sql", "utf8")).simple();
    const dashboard = postgres(withDb(url!, CLOUD_DB, DASHBOARD), { max: 1, onnotice: () => {} });
    try {
      await dashboard.unsafe(readFileSync("tests/fixtures/control-schema.sql", "utf8")).simple();
    } finally {
      await dashboard.end({ timeout: 5 });
    }
  }, 60_000);

  afterAll(async () => {
    await admin?.end({ timeout: 5 });
  });

  it("migrates as routy_gateway into the telemetry schema, safely from two instances at once", async () => {
    const gatewayUrl = withDb(url!, CLOUD_DB, GATEWAY);
    // Without the advisory lock, two concurrent runs both try to create the same tables.
    await Promise.all([runMigrations(gatewayUrl, { searchPath: "telemetry" }), runMigrations(gatewayUrl, { searchPath: "telemetry" })]);

    const tables = await admin<{ schemaname: string; tablename: string; tableowner: string }[]>`
      select schemaname, tablename, tableowner from pg_tables where schemaname in ('public', 'telemetry')`;
    const names = tables.map((t) => t.tablename);
    expect(names).toEqual(expect.arrayContaining(["inference_requests", "routing_decisions", "routing_sessions", "quality_checks"]));
    expect(tables.every((t) => t.schemaname === "telemetry" && t.tableowner === "routy_gateway")).toBe(true);

    const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as { entries: unknown[] };
    const [applied] = await admin<{ n: number }[]>`select count(*)::int as n from drizzle.__drizzle_migrations`;
    expect(applied!.n).toBe(journal.entries.length);
  }, 60_000);

  it("passes the startup checks as routy_gateway, and reports a pool whose settings did not take effect", async () => {
    const gatewayUrl = withDb(url!, CLOUD_DB, GATEWAY);
    const ok = createDatabase(gatewayUrl, { max: 1, statementTimeoutMs: 15_000, searchPath: "telemetry" });
    const wrong = createDatabase(gatewayUrl, { max: 1, statementTimeoutMs: 15_000, searchPath: "public" });
    try {
      expect(await runCloudStartupChecks([{ name: "request-path", sql: ok.sql, searchPath: "telemetry", statementTimeoutMs: 15_000 }])).toEqual([]);
      const badPath = await runCloudStartupChecks([{ name: "request-path", sql: wrong.sql, searchPath: "telemetry", statementTimeoutMs: 15_000 }]);
      expect(badPath).toHaveLength(1);
      expect(badPath[0]).toContain("search_path");
      const badTimeout = await runCloudStartupChecks([{ name: "analytics", sql: ok.sql, searchPath: "telemetry", statementTimeoutMs: 30_000 }]);
      expect(badTimeout).toHaveLength(1);
      expect(badTimeout[0]).toContain("statement_timeout");
    } finally {
      await Promise.all([ok.close(), wrong.close()]);
    }
  });

  it("routy_gateway reads the five control tables C4.2 gives it, sees no rows of the others, and writes none", async () => {
    // Seed as the dashboard (the owner, which bypasses RLS): one user, org and CLI token.
    const dashboard = postgres(withDb(url!, CLOUD_DB, DASHBOARD), { max: 1, onnotice: () => {} });
    const gateway = postgres(withDb(url!, CLOUD_DB, GATEWAY), { max: 1, onnotice: () => {} });
    try {
      const userId = "11111111-1111-4111-8111-111111111111";
      await dashboard`insert into control.users (id, email) values (${userId}, 'cto@example.test') on conflict do nothing`;
      await dashboard`insert into control.orgs (name) values ('boot-test org')`;
      await dashboard`insert into control.cli_tokens (user_id, token_hash, client_name, expires_at)
        values (${userId}, ${"a".repeat(64)}, 'laptop', now() + interval '90 days') on conflict do nothing`;

      for (const table of ["orgs", "projects", "environments", "provider_credentials", "api_keys"]) {
        await expect(gateway.unsafe(`select 1 from control.${table} limit 1`)).resolves.toBeDefined();
      }
      expect((await gateway`select count(*)::int as n from control.orgs`)[0]!.n).toBeGreaterThan(0);
      expect((await gateway`select count(*)::int as n from control.org_effective_plan`)[0]!.n).toBeGreaterThan(0);
      // The C4.1 default privileges grant SELECT on every control table; row level security
      // (no gateway_read policy) is what hides the rest.
      expect((await gateway`select count(*)::int as n from control.cli_tokens`)[0]!.n).toBe(0);
      expect((await gateway`select count(*)::int as n from control.users`)[0]!.n).toBe(0);
      await expect(gateway`insert into control.orgs (name) values ('x')`).rejects.toThrow(/permission denied/);
      await expect(gateway`update control.api_keys set revoked_at = now()`).rejects.toThrow(/permission denied/);
    } finally {
      await Promise.all([dashboard.end({ timeout: 5 }), gateway.end({ timeout: 5 })]);
    }
  });

  it("reports a database without the control schema", async () => {
    const plain = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      expect(await checkControlSchemaReadable(plain)).toContain(CONTROL_SCHEMA_UNREADABLE);
    } finally {
      await plain.end({ timeout: 5 });
    }
  });

  it("the real server starts in cloud mode and rejects every API request until tenant auth exists", async () => {
    const port = await freePort();
    const server = await startServer(cloudEnv(withDb(url!, CLOUD_DB, GATEWAY), port), "Routy listening");
    try {
      expect(server.output()).toContain("Routy listening");
      expect(server.output()).toContain("Routy Cloud mode");
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBeLessThan(600);
      const models = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer rty_dev_${"a".repeat(32)}` } });
      expect(models.status).toBe(401);
    } finally {
      await server.stop();
    }
    // The master key never reaches the log.
    expect(server.output()).not.toContain("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=");
  }, 60_000);

  it("the real server refuses to start in cloud mode when the control schema is missing", async () => {
    const port = await freePort();
    // The plain test database: the search_path setting applies, but there is no control schema.
    const server = await startServer(cloudEnv(url!, port), "Routy listening");
    expect(await server.exited).toBe(1);
    expect(server.output()).toContain(CONTROL_SCHEMA_UNREADABLE);
    expect(server.output()).not.toContain("Routy listening");
  }, 60_000);
});
