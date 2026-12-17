import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type RoutyApp } from "../../src/app.js";
import { encryptCredential } from "../../src/cloud/credential-crypto.js";
import { CloudKeyAuthenticator, type KeyLookup, type KeyRow } from "../../src/cloud/key-authenticator.js";
import { generateApiKey, sha256Hex } from "../../src/cloud/keys.js";
import { TenantRuntime, type CredentialRow, type CredentialSource } from "../../src/cloud/tenant-runtime.js";
import { Catalogue } from "../../src/cloud/catalogue.js";
import { PriceSheet } from "../../src/config/price-sheet.js";
import { CLOUD_ROUTING_CONFIG_PATH } from "../../src/config/env.js";
import { loadRoutingConfigFile } from "../../src/core/routing/routing.config.js";
import { stubSql } from "../helpers/cloud-app.js";
import { UsageCounter } from "../../src/cloud/usage-counter.js";
import { ProviderRegistry } from "../../src/core/providers/provider-registry.js";
import { InMemoryTelemetrySink } from "../../src/observability/telemetry.service.js";
import { startFakeUpstream } from "../../scripts/fake-upstream.js";

// GW-2 through the real app in cloud mode: tenant keys → their own encrypted credentials →
// the fake upstream. No database: the key and credential lookups are stubs over real rows.

const APP = "https://app.example.test";
const MASTER = Buffer.from("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "base64");
const keys = { get: (v: number) => (v === 1 ? MASTER : undefined) };
// No catalogue models here: these tenants only have a custom provider (catalogue tests: cloud-gw3.test.ts).
const catalogue = new Catalogue([], new PriceSheet([]));

interface Tenant {
  key: string;
  row: KeyRow;
  credentials: CredentialRow[];
  providerKey: string;
}

function tenant(slug: string, upstreamUrl: string, opts: { breakCredential?: boolean; extra?: CredentialRow[] } = {}): Tenant {
  const projectId = randomUUID();
  const environmentId = randomUUID();
  const key = generateApiKey("development");
  const credentialId = randomUUID();
  const providerKey = `sk-tenant-${slug}-${randomUUID()}`;
  // A broken credential: encrypted for another project, so its AAD doesn't match (C6).
  const enc = encryptCredential({ plaintext: providerKey, credentialId, projectId: opts.breakCredential ? randomUUID() : projectId, keyVersion: 1, key: MASTER });
  return {
    key,
    providerKey,
    row: {
      key_id: randomUUID(),
      project_id: projectId,
      environment_id: environmentId,
      environment: "development",
      mode: "shadow",
      strategy: "balanced",
      daily_spend_cap_usd: null,
      org_id: randomUUID(),
      project_slug: slug,
      daily_request_limit: null,
      effective_plan: "pro",
    },
    credentials: [
      {
        id: credentialId,
        project_id: projectId,
        environment_id: null,
        provider: "custom",
        slug: "fake",
        base_url: upstreamUrl,
        max_tokens_field: null,
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        auth_tag: enc.authTag,
        key_version: 1,
        last4: enc.last4,
        updated_at: new Date("2026-12-17T00:00:00Z"),
      },
      ...(opts.extra ?? []),
    ],
  };
}

let upstream: Awaited<ReturnType<typeof startFakeUpstream>>;
let routy: RoutyApp;
let runtime: TenantRuntime;
const seen: { authorization: string | undefined; model: string }[] = [];
const lines: string[] = [];
let a: Tenant, b: Tenant, broken: Tenant;

beforeAll(async () => {
  upstream = await startFakeUpstream({ port: 0 });
  a = tenant("alpha", upstream.url);
  b = tenant("beta", upstream.url);
  broken = tenant("broken", upstream.url, { breakCredential: true });
  const tenants = [a, b, broken];
  const lookup: KeyLookup = { findByHash: async (h) => tenants.find((t) => sha256Hex(t.key) === h)?.row ?? null };
  const source: CredentialSource = { activeCredentials: async (p) => tenants.find((t) => t.row.project_id === p)?.credentials ?? [] };
  // Records what reached the upstream, so the test can check whose key was sent.
  const recordingFetch: typeof fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { model: string }) : { model: "" };
    seen.push({ authorization: new Headers(init?.headers).get("authorization") ?? undefined, model: body.model });
    return fetch(input, init);
  };
  const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
  runtime = new TenantRuntime({
    source,
    keys,
    catalogue,
    logger,
    appUrl: APP,
    timeoutMs: 5_000,
    queueTimeoutMs: 50,
    allowPrivateUpstreams: true,
    credentialsTtlMs: 30_000,
    providerCacheMax: 100,
    fetchImpl: recordingFetch,
  });
  routy = await buildApp({
    logger,
    routyApiKey: "unused-static-key-unused-static-key",
    cloud: true,
    authenticator: new CloudKeyAuthenticator({ lookup, logger, appUrl: APP, cacheMax: 100, positiveTtlMs: 60_000, negativeTtlMs: 10_000 }),
    tenants: runtime,
    usage: new UsageCounter({ sql: stubSql(), logger, flushMs: 60_000 }),
    providers: new ProviderRegistry(),
    models: [],
    telemetrySink: new InMemoryTelemetrySink(),
    routing: loadRoutingConfigFile(CLOUD_ROUTING_CONFIG_PATH),
  });
});
afterAll(async () => {
  await routy.app.close();
  await upstream.close();
});
beforeEach(() => {
  seen.length = 0;
  lines.length = 0;
});

const chat = (t: Tenant, body: Record<string, unknown>) =>
  routy.app.inject({ method: "POST", url: "/v1/chat/completions", headers: { authorization: `Bearer ${t.key}` }, payload: { messages: [{ role: "user", content: "hi there" }], ...body } });

describe("cloud mode: tenant credentials (GW-2)", () => {
  it("serves a completion from the tenant's own credential, with the decrypted key sent upstream", async () => {
    const res = await chat(a, { model: "fake/fake-small" });
    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0].message.content).toBe("Hello from the fake upstream (model fake-small).");
    expect(res.json().usage).toMatchObject({ prompt_tokens: 2, completion_tokens: 7 });
    expect(res.headers["x-routy-provider"]).toBe("fake");
    expect(seen).toEqual([{ authorization: `Bearer ${a.providerKey}`, model: "fake-small" }]);
  });

  it("streams", async () => {
    const res = await chat(b, { model: "fake-large", stream: true });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const text = res.body
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => (JSON.parse(l.slice(6)) as { choices: { delta?: { content?: string } }[] }).choices[0]?.delta?.content ?? "")
      .join("");
    expect(text).toBe("Hello from the fake upstream (model fake-large).");
    expect(res.body.trim().endsWith("data: [DONE]")).toBe(true);
    expect(seen[0]).toEqual({ authorization: `Bearer ${b.providerKey}`, model: "fake-large" });
  });

  it("works on the Anthropic Messages API too", async () => {
    const res = await routy.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-api-key": a.key, "anthropic-version": "2023-06-01" },
      payload: { model: "fake/fake-small", max_tokens: 50, messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ type: "message", content: [{ type: "text", text: "Hello from the fake upstream (model fake-small)." }] });
  });

  it("isolates an upstream 429 to the credential that got it", async () => {
    const limited = await chat(a, { model: "fake/x-fail429" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("2");
    // Tenant A's credential is held for the Retry-After: refused without reaching the upstream.
    const held = await chat(a, { model: "fake/fake-small" });
    expect(held.statusCode).toBe(429);
    // Tenant B, same upstream, its own credential: unaffected.
    const other = await chat(b, { model: "fake/fake-small" });
    expect(other.statusCode).toBe(200);
    expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${a.providerKey}`, `Bearer ${b.providerKey}`]);
  });

  it("an upstream 401 on the saved key: 502 with the cloud message, no retry, credential unhealthy", async () => {
    const res = await chat(b, { model: "fake/x-fail401" });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatchObject({
      type: "upstream_error",
      code: "provider_authentication_failed",
      message: `fake rejected the key saved in Routy (ending ${b.providerKey.slice(-4)}). Update it at ${APP}/p/beta/providers`,
    });
    expect(seen).toHaveLength(1);
    expect(runtime.isHealthy(b.credentials[0]!.id)).toBe(false);
    expect(runtime.isHealthy(a.credentials[0]!.id)).toBe(true);
  });

  it("a credential that can't be decrypted: 502 provider_credential_unreadable, logged by id only", async () => {
    const res = await chat(broken, { model: "fake/fake-small" });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatchObject({
      type: "upstream_error",
      code: "provider_credential_unreadable",
      message: `Routy couldn't read the saved fake key. Re-add it at ${APP}/p/broken/providers`,
    });
    expect(seen).toHaveLength(0);
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === "cloud: provider credential can't be decrypted");
    expect(logged).toMatchObject({ level: 50, credential_id: broken.credentials[0]!.id });
  });

  it("has nothing to route model auto to with only a custom provider, and refuses client routing controls", async () => {
    const auto = await chat(a, { model: "auto" });
    expect(auto.statusCode).toBe(400);
    expect(auto.json().error.code).toBe("no_eligible_model");
    const controls = await chat(a, { model: "fake/fake-small", routing: { strategy: "cheapest" } });
    expect(controls.statusCode).toBe(400);
    expect(controls.json().error.code).toBe("invalid_routing_control");
  });

  it("never leaks a decrypted key: not in responses, errors or logs, even when a provider call throws it", async () => {
    // A transport failure whose message carries the outgoing Authorization header.
    const leaky = new TenantRuntime({
      source: { activeCredentials: async () => a.credentials },
      keys,
      catalogue,
      logger: pino({ level: "info" }, { write: (s: string) => void lines.push(s) }),
      appUrl: APP,
      timeoutMs: 5_000,
      queueTimeoutMs: 50,
      allowPrivateUpstreams: true,
      credentialsTtlMs: 30_000,
      providerCacheMax: 10,
      fetchImpl: async (_input, init) => {
        throw new TypeError(`socket hang up while sending ${new Headers(init?.headers).get("authorization")}`, { cause: { headers: init?.headers } });
      },
    });
    const ctx = await leaky.contextFor((await new CloudKeyAuthenticator({ lookup: { findByHash: async () => a.row }, logger: pino({ level: "silent" }), appUrl: APP, cacheMax: 1, positiveTtlMs: 1, negativeTtlMs: 1 }).authenticate(a.key))!);
    const target = leaky.target(ctx, "fake/fake-small");
    const err = await target.provider
      .generate({ providerModelId: "fake-small", messages: [{ role: "user", content: "hi" }], params: {} }, { signal: new AbortController().signal, requestId: "req_test" })
      .then(
        () => null,
        (e: unknown) => e as Error,
      );
    expect(err).toBeInstanceOf(Error);
    // inspect prints the whole cause chain (JSON.stringify would drop an Error cause's message).
    const serialized = inspect(err, { depth: 10 }) + JSON.stringify({ ...err });
    expect(serialized).not.toContain(a.providerKey);

    // And through the app, on every path above: no provider key in any log line.
    const all = lines.join("\n");
    for (const t of [a, b, broken]) expect(all).not.toContain(t.providerKey);
  });
});
