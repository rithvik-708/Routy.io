/**
 * Seed a local control schema for Routy Cloud development (contract C16): `pnpm cloud:seed`.
 *
 * With DATABASE_URL pointing at a local database where C4.1 and the control schema exist, as a
 * role that may write `control` (a superuser, or routy_dashboard), it creates an org on a Pro
 * trial, a project `demo` with its three environments, a `custom` credential `fake` pointing at
 * the fake upstream (`pnpm fake-upstream`), encrypted per C6 with ROUTY_CREDENTIALS_KEY_V1, and
 * one Routy key per environment. The keys are printed once and stored only as hashes.
 *
 * Environment: DATABASE_URL, ROUTY_CREDENTIALS_KEY_V1, FAKE_UPSTREAM_URL (http://127.0.0.1:4010/v1).
 * Refused with NODE_ENV=production.
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { parseCredentialKeys } from "../src/config/env.js";
import { encryptCredential } from "../src/cloud/credential-crypto.js";
import { displayPrefix, generateApiKey, sha256Hex, type EnvironmentName } from "../src/cloud/keys.js";

export interface SeededTenant {
  orgId: string;
  projectId: string;
  projectSlug: string;
  environments: Record<EnvironmentName, string>;
  credentialId: string;
  /** Plaintext Routy keys, one per environment. Shown once. */
  keys: Record<EnvironmentName, string>;
}

export interface SeedOptions {
  /** The C6 master key (32 bytes) and its version. */
  key: Buffer;
  keyVersion: number;
  fakeUpstreamUrl: string;
  /** The provider key the gateway will send upstream (the fake upstream accepts any). */
  providerKey?: string;
  projectSlug?: string;
  credentialSlug?: string;
}

export async function seedDemoTenant(sql: postgres.Sql, opts: SeedOptions): Promise<SeededTenant> {
  const projectSlug = opts.projectSlug ?? "demo";
  return sql.begin(async (tx) => {
    const [org] = await tx<{ id: string }[]>`
      insert into control.orgs (name, trial_ends_at) values ('Routy local seed', now() + interval '14 days') returning id`;
    const [project] = await tx<{ id: string }[]>`
      insert into control.projects (org_id, name, slug) values (${org!.id}, ${projectSlug}, ${projectSlug}) returning id`;
    const envRows = await tx<{ id: string; name: EnvironmentName }[]>`
      insert into control.environments (project_id, name)
      select ${project!.id}, n from unnest(array['production','staging','development']) as n returning id, name`;
    const environments = Object.fromEntries(envRows.map((e) => [e.name, e.id])) as Record<EnvironmentName, string>;

    const credentialId = randomUUID();
    const enc = encryptCredential({
      plaintext: opts.providerKey ?? "fake-upstream-key-0000",
      credentialId,
      projectId: project!.id,
      keyVersion: opts.keyVersion,
      key: opts.key,
    });
    await tx`
      insert into control.provider_credentials
        (id, project_id, environment_id, provider, slug, base_url, ciphertext, iv, auth_tag, key_version, last4, last_verified_at)
      values (${credentialId}, ${project!.id}, null, 'custom', ${opts.credentialSlug ?? "fake"}, ${opts.fakeUpstreamUrl},
              ${enc.ciphertext}, ${enc.iv}, ${enc.authTag}, ${enc.keyVersion}, ${enc.last4}, now())`;

    const keys = {} as Record<EnvironmentName, string>;
    for (const env of ["production", "staging", "development"] as const) {
      const key = generateApiKey(env);
      keys[env] = key;
      await tx`
        insert into control.api_keys (project_id, environment_id, name, display_prefix, key_hash, created_via)
        values (${project!.id}, ${environments[env]}, ${`${env}-key-1`}, ${displayPrefix(key)}, ${sha256Hex(key)}, 'dashboard')`;
    }
    return { orgId: org!.id, projectId: project!.id, projectSlug, environments, credentialId, keys };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env["NODE_ENV"] === "production") {
    console.error("cloud:seed is for local development only; refused with NODE_ENV=production.");
    process.exit(1);
  }
  const url = process.env["DATABASE_URL"];
  const { ring, issues } = parseCredentialKeys(process.env);
  const key = ring.get(1);
  if (!url || !key) {
    console.error([!url ? "DATABASE_URL is not set." : "", ...issues, !key ? "ROUTY_CREDENTIALS_KEY_V1 is not set." : ""].filter(Boolean).join("\n"));
    process.exit(1);
  }
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const s = await seedDemoTenant(sql, { key, keyVersion: 1, fakeUpstreamUrl: process.env["FAKE_UPSTREAM_URL"] ?? "http://127.0.0.1:4010/v1" });
    console.log(`Seeded org ${s.orgId}, project "${s.projectSlug}" (${s.projectId}) with custom provider "fake".`);
    console.log("Routy keys (shown once; only their hashes are stored):");
    for (const [env, k] of Object.entries(s.keys)) console.log(`  ${env.padEnd(11)} ${k}`);
    console.log('Try: curl $API/v1/chat/completions -H "Authorization: Bearer <development key>" -H "content-type: application/json" \\');
    console.log(`       -d '{"model":"fake/fake-small","messages":[{"role":"user","content":"hi"}]}'`);
  } catch (err) {
    console.error("Seeding failed:", (err as Error).message);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
