import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type RoutyApp } from "../../src/app.js";
import { Catalogue, catalogueEntrySchema, type CatalogueEntry } from "../../src/cloud/catalogue.js";
import { encryptCredential } from "../../src/cloud/credential-crypto.js";
import { CloudKeyAuthenticator, type KeyLookup, type KeyRow } from "../../src/cloud/key-authenticator.js";
import { generateApiKey, sha256Hex } from "../../src/cloud/keys.js";
import { ProxiedRequestCounter } from "../../src/cloud/proxied-counter.js";
import { TenantRuntime, type CredentialRow, type CredentialSource } from "../../src/cloud/tenant-runtime.js";
import { PriceSheet, type PriceSheetEntry } from "../../src/config/price-sheet.js";
import { CLOUD_ROUTING_CONFIG_PATH } from "../../src/config/env.js";
import { loadRoutingConfigFile } from "../../src/core/routing/routing.config.js";
import { UsageCounter } from "../../src/cloud/usage-counter.js";
import { ProviderRegistry } from "../../src/core/providers/provider-registry.js";
import { InMemoryTelemetrySink } from "../../src/observability/telemetry.service.js";

// GW-3 through the real app in cloud mode: per-tenant /v1/models, the C11.5 errors of model
// resolution, cloud /health, and the /v1/* proxy. The OpenAI and Anthropic preset hosts are
// rewritten to a local server that records what arrives. No database.

const APP = "https://app.example.test";
const MASTER = Buffer.from("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "base64");
const keys = { get: (v: number) => (v === 1 ? MASTER : undefined) };

const price = (provider: string, model: string): PriceSheetEntry => ({
  provider,
  model,
  pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 2, currency: "USD", version: "test", source: "test fixture", sourceUrl: "https://example.test/pricing", verifiedAt: "2026-12-17" },
});
const entry = (e: Partial<CatalogueEntry> & Pick<CatalogueEntry, "id" | "provider">): CatalogueEntry =>
  catalogueEntrySchema.parse({
    providerModelId: e.id,
    displayName: e.id,
    capabilities: { streaming: true, toolCalling: true, jsonMode: true, vision: false },
    contextWindow: 128_000,
    priceRef: null,
    routing: { tier: "small", routable: false },
    verifiedAt: "2026-12-17",
    sources: ["https://example.test/models"],
    ...e,
  }) as CatalogueEntry;
const catalogue = new Catalogue(
  [
    entry({ id: "gpt-4o-mini", provider: "openai", priceRef: "openai:gpt-4o-mini", aliases: ["gpt-4o-mini-2024-07-18"] }),
    entry({ id: "claude-haiku-4-5", provider: "anthropic" }),
    entry({ id: "gemini-4-neon", provider: "google" }),
    entry({ id: "gpt-retired", provider: "openai", enabled: false }),
  ],
  new PriceSheet([price("openai", "gpt-4o-mini"), price("openai", "gpt-4o")]),
);

interface Tenant {
  key: string;
  row: KeyRow;
  credentials: CredentialRow[];
  providerKeys: Record<string, string>;
}

function tenant(slug: string, providers: Array<"openai" | "anthropic" | "custom">, over: Partial<KeyRow> = {}): Tenant {
  const projectId = randomUUID();
  const providerKeys: Record<string, string> = {};
  const credentials = providers.map((provider): CredentialRow => {
    const id = randomUUID();
    const plaintext = `sk-${provider}-${slug}-${randomUUID()}`;
    providerKeys[provider] = plaintext;
    const enc = encryptCredential({ plaintext, credentialId: id, projectId, keyVersion: 1, key: MASTER });
    return {
      id,
      project_id: projectId,
      environment_id: null,
      provider,
      slug: provider === "custom" ? "fake" : provider,
      base_url: provider === "custom" ? "http://127.0.0.1:9/v1" : null,
      max_tokens_field: null,
      ciphertext: enc.ciphertext,
      iv: enc.iv,
      auth_tag: enc.authTag,
      key_version: 1,
      last4: enc.last4,
      updated_at: new Date("2026-12-17T00:00:00Z"),
    };
  });
  return {
    key: generateApiKey("development"),
    providerKeys,
    credentials,
    row: {
      key_id: randomUUID(),
      project_id: projectId,
      environment_id: randomUUID(),
      environment: "development",
      mode: "shadow",
      strategy: "balanced",
      daily_spend_cap_usd: null,
      org_id: randomUUID(),
      project_slug: slug,
      daily_request_limit: null,
      effective_plan: "pro",
      ...over,
    },
  };
}

interface Received {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}
const received: Received[] = [];
const AUDIO = [Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(64 * 1024, 7), Buffer.from("end")];

/** Stands in for api.openai.com/v1 (/openai/...) and api.anthropic.com/v1 (/anthropic/...). */
function startProviders(): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    received.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    const path = req.url!.split("?")[0];
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    if (path === "/openai/chat/completions") {
      const { model } = JSON.parse(body.toString()) as { model: string };
      return json(200, {
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: `ok from ${model}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
      });
    }
    if (path === "/openai/embeddings") return json(200, { object: "list", data: [{ object: "embedding", index: 0, embedding: [0.25, -0.5] }], model: "text-embedding-3-small" });
    if (path === "/openai/files") return json(200, { object: "file", bytes: body.length, content_type: req.headers["content-type"] });
    if (path === "/openai/audio/speech") {
      res.writeHead(200, { "content-type": "audio/mpeg", "x-upstream": "speech" });
      for (const c of AUDIO) {
        res.write(c);
        await new Promise((r) => setImmediate(r));
      }
      return res.end();
    }
    if (path === "/anthropic/messages/batches") return json(200, { id: "msgbatch_1", type: "message_batch" });
    return json(404, { error: { message: "No such model: nope", type: "invalid_request_error", code: "model_not_found" } }, { "x-request-id": "req_upstream_1", "x-upstream-trace": "t-1" });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

let providers: Server;
let routy: RoutyApp;
let dbUp = true;
const sqlCalls: unknown[][] = [];
let counter: ProxiedRequestCounter;
const lines: string[] = [];
let pro: Tenant, free: Tenant, passthrough: Tenant, customOnly: Tenant, none: Tenant;

beforeAll(async () => {
  providers = await startProviders();
  const local = `http://127.0.0.1:${(providers.address() as AddressInfo).port}`;
  pro = tenant("pro-app", ["openai", "anthropic"]);
  free = tenant("free-app", ["openai"], { effective_plan: "free" });
  passthrough = tenant("quiet-app", ["openai"], { mode: "passthrough" });
  customOnly = tenant("custom-app", ["custom"]);
  none = tenant("empty-app", []);
  const tenants = [pro, free, passthrough, customOnly, none];
  const lookup: KeyLookup = { findByHash: async (h) => tenants.find((t) => sha256Hex(t.key) === h)?.row ?? null };
  const source: CredentialSource = { activeCredentials: async (p) => tenants.find((t) => t.row.project_id === p)?.credentials ?? [] };
  const rewrite: typeof fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
      .replace("https://api.openai.com/v1", `${local}/openai`)
      .replace("https://api.anthropic.com/v1", `${local}/anthropic`);
    return fetch(url, init);
  };
  const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
  // A stand-in for postgres.js's tagged template: records the parameters of each write.
  const sql = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
    sqlCalls.push(values);
    return Promise.resolve([]);
  }) as never;
  counter = new ProxiedRequestCounter(sql, logger, 60_000);
  routy = await buildApp({
    logger,
    routyApiKey: "unused-static-key-unused-static-key",
    cloud: true,
    authenticator: new CloudKeyAuthenticator({ lookup, logger, appUrl: APP, cacheMax: 100, positiveTtlMs: 60_000, negativeTtlMs: 10_000 }),
    tenants: new TenantRuntime({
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
      fetchImpl: rewrite,
    }),
    proxiedCounter: counter,
    cloudProxyTimeoutMs: 5_000,
    cloudDatabaseCheck: async () => dbUp,
    usage: new UsageCounter({ sql: (() => Promise.resolve([])) as never, logger, flushMs: 60_000 }),
    providers: new ProviderRegistry(),
    models: [],
    telemetrySink: new InMemoryTelemetrySink(),
    routing: loadRoutingConfigFile(CLOUD_ROUTING_CONFIG_PATH),
  });
});
afterAll(async () => {
  await routy.app.close();
  await new Promise((r) => providers.close(r));
});
beforeEach(() => {
  received.length = 0;
  lines.length = 0;
});

const auth = (t: Tenant) => ({ authorization: `Bearer ${t.key}` });
const chat = (t: Tenant, model: string) =>
  routy.app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth(t), payload: { model, messages: [{ role: "user", content: "hi" }] } });

describe("cloud /v1/models (GW-3)", () => {
  it("lists the enabled catalogue models the tenant's providers serve, then auto for Pro", async () => {
    const res = await routy.app.inject({ method: "GET", url: "/v1/models", headers: auth(pro) });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Array<{ id: string; owned_by: string }>;
    expect(data.map((m) => [m.id, m.owned_by])).toEqual([
      ["gpt-4o-mini", "openai"],
      ["claude-haiku-4-5", "anthropic"],
      ["auto", "routy"],
    ]);
  });

  it("leaves out auto on Free, and lists nothing a custom-only tenant could name from the catalogue", async () => {
    const f = await routy.app.inject({ method: "GET", url: "/v1/models", headers: auth(free) });
    expect((f.json().data as Array<{ id: string }>).map((m) => m.id)).toEqual(["gpt-4o-mini"]);
    const c = await routy.app.inject({ method: "GET", url: "/v1/models", headers: auth(customOnly) });
    expect(c.json().data).toEqual([]);
  });

  it("retrieves one model by id or alias, and 404s what the tenant can't use", async () => {
    const byAlias = await routy.app.inject({ method: "GET", url: "/v1/models/gpt-4o-mini-2024-07-18", headers: auth(pro) });
    expect(byAlias.json()).toMatchObject({ id: "gpt-4o-mini", owned_by: "openai" });
    expect((await routy.app.inject({ method: "GET", url: "/v1/models/auto", headers: auth(pro) })).json().id).toBe("auto");
    expect((await routy.app.inject({ method: "GET", url: "/v1/models/auto", headers: auth(free) })).statusCode).toBe(404);
    expect((await routy.app.inject({ method: "GET", url: "/v1/models/gemini-4-neon", headers: auth(pro) })).statusCode).toBe(404);
    expect((await routy.app.inject({ method: "GET", url: "/v1/models/gpt-retired", headers: auth(pro) })).statusCode).toBe(404);
  });
});

describe("cloud model resolution through the inference routes (C11.6)", () => {
  it("forwards a model missing from the catalogue by its prefix (gpt-4o → openai), priced from the sheet", async () => {
    const res = await chat(pro, "gpt-4o");
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-routy-provider"]).toBe("openai");
    expect(res.json().choices[0].message.content).toBe("ok from gpt-4o");
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe(`Bearer ${pro.providerKeys.openai}`);
  });

  it("serves a catalogue alias as the provider's model id", async () => {
    const res = await chat(pro, "gpt-4o-mini-2024-07-18");
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(received[0]!.body.toString()).model).toBe("gpt-4o-mini");
  });

  it("returns the exact C11.5 errors", async () => {
    const cases: Array<[Tenant, string, number, string, string]> = [
      [free, "auto", 403, "plan_feature_unavailable", `Model "auto" needs Routy Pro. Name a model, or upgrade at ${APP}/billing`],
      [passthrough, "routy/auto", 400, "routing_disabled", `Routing is off in this environment (passthrough). Name a model, or change the mode at ${APP}/p/quiet-app/routing`],
      [free, "claude-haiku-4-5", 400, "provider_not_configured", `This project has no Anthropic key. Add one at ${APP}/p/free-app/providers`],
      [pro, "gemini-4-neon", 400, "provider_not_configured", `This project has no Google key. Add one at ${APP}/p/pro-app/providers`],
      [pro, "llama-local", 400, "model_not_found", `Routy can't tell which provider serves "llama-local". Use "<provider>/llama-local" (for example "deepinfra/llama-local"), or add the provider at ${APP}/p/pro-app/providers`],
    ];
    for (const [t, model, status, code, message] of cases) {
      const res = await chat(t, model);
      expect([res.statusCode, res.json().error.code, res.json().error.message], model).toEqual([status, code, message]);
    }
    expect((await chat(free, "auto")).json().error.type).toBe("permission_error");
    expect(received).toEqual([]);
  });

  it("uses the Anthropic error shape on /v1/messages", async () => {
    const res = await routy.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { ...auth(free), "anthropic-version": "2023-06-01" },
      payload: { model: "auto", max_tokens: 10, messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: "error", error: { type: "permission_error" } });
  });
});

describe("cloud /health (C11.2)", () => {
  it("needs no key and says only ok, or 503 when the database check fails", async () => {
    const ok = await routy.app.inject({ method: "GET", url: "/health" });
    expect([ok.statusCode, ok.json(), ok.headers["cache-control"]]).toEqual([200, { status: "ok" }, "no-store"]);
    dbUp = false;
    try {
      const down = await routy.app.inject({ method: "GET", url: "/health" });
      expect([down.statusCode, down.json()]).toEqual([503, { status: "unavailable" }]);
    } finally {
      dbUp = true;
    }
  });
});

describe("cloud /v1/* proxy: proxied, not analysed (C11.2)", () => {
  it("forwards embeddings JSON with the tenant's key, never the Routy key or x-routy-* headers", async () => {
    const payload = JSON.stringify({ model: "text-embedding-3-small", input: "hello" });
    const res = await routy.app.inject({
      method: "POST",
      url: "/v1/embeddings?trace=1",
      headers: { ...auth(pro), "content-type": "application/json", "x-routy-tag": "search", "openai-organization": "org-1" },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data[0].embedding).toEqual([0.25, -0.5]);
    expect(received).toHaveLength(1);
    const r = received[0]!;
    expect([r.method, r.url, r.body.toString()]).toEqual(["POST", "/openai/embeddings?trace=1", payload]);
    expect(r.headers.authorization).toBe(`Bearer ${pro.providerKeys.openai}`);
    expect(r.headers["openai-organization"]).toBe("org-1");
    expect(r.headers["x-routy-tag"]).toBeUndefined();
    expect(JSON.stringify(r.headers)).not.toContain(pro.key);
    expect(lines.join("")).not.toContain(pro.providerKeys.openai);
    const log = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === "proxied request");
    expect(log).toMatchObject({ path: "/v1/embeddings", provider: "openai", status: 200, project_id: pro.row.project_id });
  });

  it("streams a multipart upload through byte for byte", async () => {
    const boundary = "----routy-test-boundary";
    const file = Buffer.alloc(200 * 1024, 1);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="purpose"\r\n\r\nbatch\r\n--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="a.jsonl"\r\ncontent-type: application/octet-stream\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await routy.app.inject({ method: "POST", url: "/v1/files", headers: { ...auth(pro), "content-type": `multipart/form-data; boundary=${boundary}` }, payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ bytes: body.length, content_type: `multipart/form-data; boundary=${boundary}` });
    expect(received[0]!.body.equals(body)).toBe(true);
  });

  it("streams a binary response (audio) back unchanged", async () => {
    const res = await routy.app.inject({ method: "POST", url: "/v1/audio/speech", headers: { ...auth(pro), "content-type": "application/json" }, payload: { model: "tts-1", input: "hi", voice: "alloy" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("audio/mpeg");
    expect(res.headers["x-upstream"]).toBe("speech");
    expect(res.rawPayload.equals(Buffer.concat(AUDIO))).toBe(true);
  });

  it("passes an upstream 4xx through unchanged, headers included (x-request-id stays Routy's own)", async () => {
    const res = await routy.app.inject({ method: "GET", url: "/v1/fine_tuning/jobs/nope", headers: auth(pro) });
    expect(res.statusCode).toBe(404);
    expect(res.headers["x-upstream-trace"]).toBe("t-1");
    expect(res.headers["x-request-id"]).toMatch(/^req_[0-9a-f]{32}$/);
    expect(res.json()).toEqual({ error: { message: "No such model: nope", type: "invalid_request_error", code: "model_not_found" } });
  });

  it("sends anthropic-version requests to the Anthropic credential with x-api-key", async () => {
    const res = await routy.app.inject({
      method: "POST",
      url: "/v1/messages/batches",
      headers: { "x-api-key": pro.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      payload: { requests: [] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().type).toBe("message_batch");
    const r = received[0]!;
    expect(r.url).toBe("/anthropic/messages/batches");
    expect(r.headers["x-api-key"]).toBe(pro.providerKeys.anthropic);
    expect(r.headers.authorization).toBeUndefined();
    expect(r.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("returns 400 provider_not_configured without a matching credential", async () => {
    const res = await routy.app.inject({ method: "POST", url: "/v1/embeddings", headers: { ...auth(none), "content-type": "application/json" }, payload: { input: "x" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: "provider_not_configured", message: `This project has no OpenAI key. Add one at ${APP}/p/empty-app/providers` });
    expect(received).toEqual([]);
  });

  it("needs a tenant key, and never proxies the routes cloud mode answers 404", async () => {
    expect((await routy.app.inject({ method: "POST", url: "/v1/embeddings", payload: { input: "x" } })).statusCode).toBe(401);
    for (const url of ["/v1/routing/strategies", "/v1/analytics/summary"]) {
      expect((await routy.app.inject({ method: "GET", url, headers: auth(pro) })).statusCode, url).toBe(404);
    }
    expect(received).toEqual([]);
  });

  it("counts proxied requests per project, environment and day, and writes them in one batch", async () => {
    await counter.flush();
    sqlCalls.length = 0;
    for (let i = 0; i < 3; i++) await routy.app.inject({ method: "POST", url: "/v1/embeddings", headers: { ...auth(pro), "content-type": "application/json" }, payload: { input: "x" } });
    await routy.app.inject({ method: "POST", url: "/v1/embeddings", headers: { ...auth(free), "content-type": "application/json" }, payload: { input: "x" } });
    await chat(pro, "gpt-4o"); // an analysed request is not a proxied one
    expect(counter.pending).toBe(2);
    await counter.flush();
    expect(counter.pending).toBe(0);
    expect(sqlCalls).toHaveLength(1);
    const [projects, environments, days, counts] = sqlCalls[0] as [string[], string[], string[], number[]];
    const today = new Date().toISOString().slice(0, 10);
    const rows = projects.map((p, i) => [p, environments[i], days[i], counts[i]]);
    expect(rows).toEqual(
      expect.arrayContaining([
        [pro.row.project_id, pro.row.environment_id, today, 3],
        [free.row.project_id, free.row.environment_id, today, 1],
      ]),
    );
  });
});
