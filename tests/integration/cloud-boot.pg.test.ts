import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createDatabase } from "../../src/database/client.js";
import { runMigrations } from "../../src/database/migrate.js";
import { checkControlSchemaReadable, CONTROL_SCHEMA_UNREADABLE, runCloudStartupChecks } from "../../src/cloud/startup-checks.js";
import { PostgresKeyLookup } from "../../src/cloud/key-authenticator.js";
import { displayPrefix, generateApiKey, sha256Hex, type EnvironmentName } from "../../src/cloud/keys.js";
import { PostgresCredentialSource } from "../../src/cloud/tenant-runtime.js";
import { ProxiedRequestCounter } from "../../src/cloud/proxied-counter.js";
import { pino } from "pino";
import { seedDemoTenant } from "../../scripts/cloud-seed.js";
import { startFakeUpstream } from "../../scripts/fake-upstream.js";

/**
 * GW-0 done-when: "cloud mode boots against a DB with C4.1 + C4.2 applied". GW-1: tenant keys
 * are checked against the control schema (contract C4.3) as routy_gateway. A fresh database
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

/** The tenant keys the key-auth tests use, seeded by the dashboard role. */
interface Seeded {
  orgId: string;
  projectId: string;
  devEnvironmentId: string;
  keys: { live: string; revoked: string; deletedProject: string; wrongPrefix: string };
  liveKeyId: string;
}

async function seedTenant(dashboard: postgres.Sql): Promise<Seeded> {
  const [org] = await dashboard<{ id: string }[]>`insert into control.orgs (name, trial_ends_at) values ('key-auth org', now() + interval '14 days') returning id`;
  const project = async (slug: string, deleted: boolean) => {
    const [p] = await dashboard<{ id: string }[]>`
      insert into control.projects (org_id, name, slug, deleted_at) values (${org!.id}, ${slug}, ${slug}, ${deleted ? new Date() : null}) returning id`;
    const envs = await dashboard<{ id: string; name: EnvironmentName }[]>`
      insert into control.environments (project_id, name)
      select ${p!.id}, n from unnest(array['production','staging','development']) as n returning id, name`;
    return { id: p!.id, env: (n: EnvironmentName) => envs.find((e) => e.name === n)!.id };
  };
  const addKey = async (projectId: string, environmentId: string, key: string, revoked = false) => {
    const [k] = await dashboard<{ id: string }[]>`
      insert into control.api_keys (project_id, environment_id, name, display_prefix, key_hash, created_via, revoked_at)
      values (${projectId}, ${environmentId}, 'test key', ${displayPrefix(key)}, ${sha256Hex(key)}, 'dashboard', ${revoked ? new Date() : null})
      returning id`;
    return k!.id;
  };
  const demo = await project("demo", false);
  const gone = await project("gone", true);
  const keys = {
    live: generateApiKey("development"),
    revoked: generateApiKey("development"),
    deletedProject: generateApiKey("development"),
    // A prod-prefixed key stored against the development environment (C5: invalid).
    wrongPrefix: generateApiKey("production"),
  };
  const liveKeyId = await addKey(demo.id, demo.env("development"), keys.live);
  await addKey(demo.id, demo.env("development"), keys.revoked, true);
  await addKey(gone.id, gone.env("development"), keys.deletedProject);
  await addKey(demo.id, demo.env("development"), keys.wrongPrefix);
  return { orgId: org!.id, projectId: demo.id, devEnvironmentId: demo.env("development"), keys, liveKeyId };
}

describe.skipIf(!url)("cloud mode boots against the contract schema (GW-0, GW-1, GW-2)", () => {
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
    expect(names).toEqual(
      expect.arrayContaining([
        "inference_requests",
        "routing_decisions",
        "routing_sessions",
        "quality_checks",
        "project_usage_daily",
        "project_limit_events",
        "api_key_usage_daily",
        "project_purges",
      ]),
    );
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

  it("runs the C4.3 key lookup as routy_gateway: live keys only", async () => {
    const dashboard = postgres(withDb(url!, CLOUD_DB, DASHBOARD), { max: 1, onnotice: () => {} });
    const gateway = postgres(withDb(url!, CLOUD_DB, GATEWAY), { max: 1, onnotice: () => {} });
    try {
      const seeded = await seedTenant(dashboard);
      const lookup = new PostgresKeyLookup(gateway);
      expect(await lookup.findByHash(sha256Hex(seeded.keys.live))).toMatchObject({
        key_id: seeded.liveKeyId,
        project_id: seeded.projectId,
        environment_id: seeded.devEnvironmentId,
        environment: "development",
        mode: "shadow",
        strategy: "balanced",
        daily_spend_cap_usd: null,
        org_id: seeded.orgId,
        project_slug: "demo",
        daily_request_limit: null,
        effective_plan: "pro", // on trial
      });
      expect(await lookup.findByHash(sha256Hex(seeded.keys.revoked))).toBeNull();
      expect(await lookup.findByHash(sha256Hex(seeded.keys.deletedProject))).toBeNull();
      expect(await lookup.findByHash("0".repeat(64))).toBeNull();
    } finally {
      await Promise.all([dashboard.end({ timeout: 5 }), gateway.end({ timeout: 5 })]);
    }
  });

  it("the real server authenticates tenant keys in cloud mode and 404s the global routes", async () => {
    const dashboard = postgres(withDb(url!, CLOUD_DB, DASHBOARD), { max: 1, onnotice: () => {} });
    let seeded: Seeded;
    try {
      seeded = await seedTenant(dashboard);
    } finally {
      await dashboard.end({ timeout: 5 });
    }
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const server = await startServer(cloudEnv(withDb(url!, CLOUD_DB, GATEWAY), port), "Routy listening");
    const get = (path: string, key?: string) => fetch(`${base}${path}`, key ? { headers: { authorization: `Bearer ${key}` } } : {});
    try {
      expect(server.output()).toContain("Routy listening");
      expect(server.output()).toContain("Routy Cloud mode");
      expect((await get("/health")).status).toBe(200);

      expect((await get("/v1/models", seeded.keys.live)).status).toBe(200);
      const anthropicStyle = await fetch(`${base}/v1/models`, { headers: { "x-api-key": seeded.keys.live } });
      expect(anthropicStyle.status).toBe(200);

      const rejected = [undefined, "not-a-key", generateApiKey("development"), seeded.keys.revoked, seeded.keys.deletedProject, seeded.keys.wrongPrefix];
      for (const [i, key] of rejected.entries()) {
        const res = await get("/v1/models", key);
        expect(res.status, `rejected key #${i}`).toBe(401);
        expect(((await res.json()) as { error: { code: string; message: string } }).error).toMatchObject({
          code: "invalid_api_key",
          message: "Invalid Routy API key. Create one at http://127.0.0.1:3000/projects",
        });
      }

      for (const path of ["/health/providers", "/v1/analytics/routing/summary", "/v1/routing/strategies", "/v1/routing/models", "/v1/routing/quality"]) {
        expect((await get(path, seeded.keys.live)).status, path).toBe(404);
      }
      const explain = await fetch(`${base}/v1/routing/explain`, {
        method: "POST",
        headers: { authorization: `Bearer ${seeded.keys.live}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(explain.status).toBe(404);
      const del = await fetch(`${base}/v1/routing/sessions/abc`, { method: "DELETE", headers: { authorization: `Bearer ${seeded.keys.live}` } });
      expect(del.status).toBe(404);
    } finally {
      await server.stop();
    }
    const out = server.output();
    expect(out).toContain(`"project_id":"${seeded.projectId}"`);
    expect(out).toContain(`"key_id":"${seeded.liveKeyId}"`);
    expect(out).toContain("cloud auth: key prefix does not match its environment");
    // Neither the keys, their hashes, nor the master key reach the log.
    for (const key of Object.values(seeded.keys)) {
      expect(out).not.toContain(key);
      expect(out).not.toContain(sha256Hex(key));
      expect(out).not.toContain(sha256Hex(key).slice(0, 12));
    }
    expect(out).not.toContain("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=");
  }, 60_000);

  it("GW-2: a seeded key gets a completion from the fake upstream, streaming and not", async () => {
    const upstream = await startFakeUpstream({ port: 0 });
    const dashboard = postgres(withDb(url!, CLOUD_DB, DASHBOARD), { max: 1, onnotice: () => {} });
    let seeded: Awaited<ReturnType<typeof seedDemoTenant>>;
    try {
      // The same code paths as pnpm cloud:seed (C5 keys, C6 encryption), as the dashboard role.
      seeded = await seedDemoTenant(dashboard, {
        key: Buffer.from("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "base64"),
        keyVersion: 1,
        fakeUpstreamUrl: upstream.url,
        providerKey: "sk-seeded-provider-key-9876",
        projectSlug: "seeded",
      });
    } finally {
      await dashboard.end({ timeout: 5 });
    }

    // The C4.3 credential query, as routy_gateway under row level security.
    const gateway = postgres(withDb(url!, CLOUD_DB, GATEWAY), { max: 1, onnotice: () => {} });
    try {
      const rows = await new PostgresCredentialSource(gateway).activeCredentials(seeded.projectId, seeded.environments.development);
      expect(rows.map((r) => [r.id, r.slug, r.provider, r.last4])).toEqual([[seeded.credentialId, "fake", "custom", "9876"]]);
    } finally {
      await gateway.end({ timeout: 5 });
    }

    const port = await freePort();
    const env = { ...cloudEnv(withDb(url!, CLOUD_DB, GATEWAY), port), ROUTY_ALLOW_PRIVATE_UPSTREAMS: "true" };
    const server = await startServer(env, "Routy listening");
    const post = (body: object) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${seeded.keys.development}`, "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
      });
    try {
      const plain = await post({ model: "fake/fake-small" });
      expect(plain.status, server.output().split("\n").filter((l) => /"level":(40|50|60)/.test(l)).join("\n")).toBe(200);
      expect(((await plain.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe(
        "Hello from the fake upstream (model fake-small).",
      );
      const streamed = await post({ model: "fake-large", stream: true });
      expect(streamed.status).toBe(200);
      const text = await streamed.text();
      expect(text).toContain('"content":"Hello "');
      expect(text.trim().endsWith("data: [DONE]")).toBe(true);
      // Production and staging keys of the same project reach the same project-wide credential.
      const prod = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${seeded.keys.production}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "fake/fake-small", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(prod.status).toBe(200);
      // GW-3: the server loaded config/catalogue.json; cloud /health checks the database and says only ok.
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect([health.status, await health.json()]).toEqual([200, { status: "ok" }]);
    } finally {
      await server.stop();
      await upstream.close();
    }
    const out = server.output();
    expect(out).not.toContain("sk-seeded-provider-key-9876");
    for (const key of Object.values(seeded.keys)) expect(out).not.toContain(key);
  }, 60_000);

  it("GW-3: proxied request counts add up in project_usage_daily, written as routy_gateway", async () => {
    // The gateway's own client, as in src/server.ts: drizzle changes how it serializes parameters.
    const handle = createDatabase(withDb(url!, CLOUD_DB, GATEWAY), { max: 1, searchPath: "telemetry" });
    const gateway = handle.sql;
    const lines: string[] = [];
    const counter = new ProxiedRequestCounter(gateway, pino({ level: "warn" }, { write: (s: string) => void lines.push(s) }), 60_000, () => new Date("2026-12-17T10:00:00Z"));
    const [p1, e1, e2] = ["8f1c2a64-0d6e-4f7b-9a51-3b2c1d0e9f01", "8f1c2a64-0d6e-4f7b-9a51-3b2c1d0e9f02", "8f1c2a64-0d6e-4f7b-9a51-3b2c1d0e9f03"];
    try {
      counter.add(p1, e1);
      counter.add(p1, e1);
      counter.add(p1, e2);
      await counter.flush();
      counter.add(p1, e1);
      await counter.flush();
      expect(lines).toEqual([]);
      const rows = await gateway<{ environment_id: string; day: string; proxied_requests: string; requests: string }[]>`
        select environment_id, day::text as day, proxied_requests::text, requests::text
        from project_usage_daily where project_id = ${p1} order by environment_id`;
      expect(rows.map((r) => [r.environment_id, r.day, r.proxied_requests, r.requests])).toEqual([
        [e1, "2026-12-17", "3", "0"],
        [e2, "2026-12-17", "1", "0"],
      ]);
    } finally {
      await handle.close();
    }
  });

  it("the real server refuses to start in cloud mode when the control schema is missing", async () => {
    const port = await freePort();
    // The plain test database: the search_path setting applies, but there is no control schema.
    const server = await startServer(cloudEnv(url!, port), "Routy listening");
    expect(await server.exited).toBe(1);
    expect(server.output()).toContain(CONTROL_SCHEMA_UNREADABLE);
    expect(server.output()).not.toContain("Routy listening");
  }, 60_000);
});
