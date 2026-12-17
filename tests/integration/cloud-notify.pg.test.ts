import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ControlCaches, ControlListener } from "../../src/cloud/control-notifications.js";
import { encryptCredential } from "../../src/cloud/credential-crypto.js";
import { PostgresKeyLookup } from "../../src/cloud/key-authenticator.js";
import { sha256Hex } from "../../src/cloud/keys.js";
import { PostgresCredentialSource } from "../../src/cloud/tenant-runtime.js";
import { seedDemoTenant, type SeededTenant } from "../../scripts/cloud-seed.js";
import { MASTER_KEY, startCloudApp, type CloudTestApp } from "../helpers/cloud-app.js";
import { createCloudDatabase, type CloudDatabase } from "../helpers/cloud-db.js";

// GW-7 on Postgres: changes made as the dashboard makes them (routy_dashboard, with pg_notify in
// the same transaction) reach a gateway whose caches would otherwise keep them for a minute.

const url = process.env["TEST_DATABASE_URL"];

describe.skipIf(!url)("LISTEN/NOTIFY (PostgreSQL)", () => {
  let db: CloudDatabase;
  beforeAll(async () => {
    db = await createCloudDatabase(url!, "routy_cloud_notify_test");
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  const seed = (slug: string): Promise<SeededTenant> => seedDemoTenant(db.dashboard, { key: MASTER_KEY, keyVersion: 1, fakeUpstreamUrl: "http://fake.test/v1", projectSlug: slug });
  const start = (over: Partial<Parameters<typeof startCloudApp>[0]> = {}): Promise<CloudTestApp> =>
    startCloudApp({ tenants: [], lookup: new PostgresKeyLookup(db.gateway.sql), source: new PostgresCredentialSource(db.gateway.sql), keyTtlMs: 600_000, credentialsTtlMs: 600_000, ...over });
  const listen = async (cloud: CloudTestApp, lines: string[] = []) => {
    const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
    const listener = new ControlListener({ url: db.gatewayUrl, notifier: db.gateway.sql, caches: new ControlCaches(cloud.authenticator, cloud.runtime, logger), logger, backoffSeconds: () => 0.05 });
    listener.start();
    await vi.waitFor(() => expect(listener.connections).toBe(1), { timeout: 5_000 });
    return listener;
  };
  /** A control change and its notification, in one transaction (contract C13). */
  const change = (t: SeededTenant, type: string, write: (tx: typeof db.dashboard) => Promise<unknown>, extra: object = {}) =>
    db.dashboard.begin(async (tx) => {
      await write(tx as unknown as typeof db.dashboard);
      const payload = { v: 1, type, org_id: t.orgId, ...(type === "plan_changed" ? {} : { project_id: t.projectId }), ...extra };
      await tx`select pg_notify('routy_control', ${JSON.stringify(payload)})`;
    });
  const within2s = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 2_000, interval: 20 });

  it("a revoked key stops working within 2 s; the project's other keys don't", async () => {
    const t = await seed("revoke");
    const cloud = await start();
    const listener = await listen(cloud);
    try {
      const [dev, prod] = [{ key: t.keys.development }, { key: t.keys.production }];
      for (const k of [dev, prod]) expect((await cloud.chat(k, { model: "fake/m" })).statusCode).toBe(200);
      const hash = sha256Hex(dev.key);
      await change(t, "api_key_revoked", (tx) => tx`update control.api_keys set revoked_at = now() where key_hash = ${hash}`, { key_hash: hash });
      await within2s(async () => expect((await cloud.chat(dev, { model: "fake/m" })).statusCode).toBe(401));
      expect((await cloud.chat(prod, { model: "fake/m" })).statusCode).toBe(200);
      expect(cloud.lines.join("")).not.toContain(hash);
    } finally {
      await listener.stop();
      await cloud.app.close();
    }
  });

  it("mode, plan, credentials and project deletion apply within 2 s", async () => {
    const t = await seed("changes");
    const cloud = await start();
    const listener = await listen(cloud);
    const k = { key: t.keys.development };
    const mode = async () => (await cloud.chat(k, { model: "fake/m" })).headers["x-routy-routing-mode"];
    try {
      expect(await mode()).toBe("shadow");
      await change(t, "environment_updated", (tx) => tx`update control.environments set mode = 'passthrough' where id = ${t.environments.development}`);
      await within2s(async () => expect(await mode()).toBeUndefined());

      expect((await cloud.chat(k, { model: "auto" })).json().error.code).toBe("routing_disabled");
      await change(t, "plan_changed", (tx) => tx`update control.orgs set trial_ends_at = now() - interval '1 day' where id = ${t.orgId}`);
      await within2s(async () => expect((await cloud.chat(k, { model: "auto" })).json().error.code).toBe("plan_feature_unavailable"));

      // A new key for the same provider: the next request carries it.
      const enc = encryptCredential({ plaintext: "replaced-provider-key", credentialId: t.credentialId, projectId: t.projectId, keyVersion: 1, key: MASTER_KEY });
      await change(
        t,
        "credential_changed",
        (tx) => tx`update control.provider_credentials set ciphertext = ${enc.ciphertext}, iv = ${enc.iv}, auth_tag = ${enc.authTag}, last4 = ${enc.last4}, updated_at = now() where id = ${t.credentialId}`,
      );
      await within2s(async () => {
        await cloud.chat(k, { model: "fake/m" });
        expect(cloud.calls.at(-1)!.apiKey).toBe("replaced-provider-key");
      });

      await change(t, "project_deleted", (tx) => tx`update control.projects set deleted_at = now() where id = ${t.projectId}`);
      await within2s(async () => expect((await cloud.chat(k, { model: "fake/m" })).statusCode).toBe(401));
    } finally {
      await listener.stop();
      await cloud.app.close();
    }
  });

  it("reconnects after losing its connection, and drops what may have changed meanwhile", async () => {
    const t = await seed("reconnect");
    const cloud = await start();
    const lines: string[] = [];
    const listener = await listen(cloud, lines);
    const k = { key: t.keys.development };
    try {
      expect((await cloud.chat(k, { model: "fake/m" })).statusCode).toBe(200);
      // A revocation whose notification nobody hears: the connection is gone at that moment.
      const killed = await db.gateway.sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'routy-listen'`;
      expect(killed.length).toBe(1); // the one dedicated connection
      await db.dashboard`update control.api_keys set revoked_at = now() where key_hash = ${sha256Hex(k.key)}`;
      await vi.waitFor(() => expect(listener.connections).toBe(2), { timeout: 5_000 });
      expect((await cloud.chat(k, { model: "fake/m" })).statusCode).toBe(401);
      // And it hears again.
      const prod = { key: t.keys.production };
      expect((await cloud.chat(prod, { model: "fake/m" })).statusCode).toBe(200);
      await change(t, "project_deleted", (tx) => tx`update control.projects set deleted_at = now() where id = ${t.projectId}`);
      await within2s(async () => expect((await cloud.chat(prod, { model: "fake/m" })).statusCode).toBe(401));
      expect(lines.filter((l) => l.includes("listening for control changes"))).toHaveLength(2);
    } finally {
      await listener.stop();
      await cloud.app.close();
    }
  });

  it("without LISTEN, cached entries expire on their own", async () => {
    const t = await seed("ttl");
    const cloud = await start({ keyTtlMs: 200, credentialsTtlMs: 200 });
    const k = { key: t.keys.development };
    try {
      expect((await cloud.chat(k, { model: "fake/m" })).statusCode).toBe(200);
      await db.dashboard`update control.api_keys set revoked_at = now() where key_hash = ${sha256Hex(k.key)}`;
      expect((await cloud.chat(k, { model: "fake/m" })).statusCode).toBe(200); // still cached
      await within2s(async () => expect((await cloud.chat(k, { model: "fake/m" })).statusCode).toBe(401));
    } finally {
      await cloud.app.close();
    }
  });

  it("warns once and keeps trying when it can't connect, or when nothing is delivered", async () => {
    const cloud = await start();
    const lines: string[] = [];
    const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
    const caches = new ControlCaches(cloud.authenticator, cloud.runtime, logger);
    const unreachable = new ControlListener({ url: "postgresql://x:x@127.0.0.1:1/x", notifier: db.gateway.sql, caches, logger, backoffSeconds: () => 0.02 });
    unreachable.start();
    // A pooler in transaction mode: LISTEN succeeds, the message never comes.
    const deaf = new ControlListener({ url: db.gatewayUrl, notifier: { notify: async () => {} } as never, caches, logger, selfTestMs: 50 });
    deaf.start();
    try {
      await vi.waitFor(() => expect(lines.filter((l) => l.includes("LISTEN is not working"))).toHaveLength(2), { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 150));
      expect(lines.filter((l) => l.includes("LISTEN is not working"))).toHaveLength(2);
      expect(unreachable.connections).toBe(0);
    } finally {
      await Promise.all([unreachable.stop(), deaf.stop()]);
      await cloud.app.close();
    }
  });
});
