import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { pino } from "pino";
import { buildApp, type AppOptions, type RoutyApp } from "../../src/app.js";
import { Catalogue, catalogueEntrySchema, type CatalogueEntry } from "../../src/cloud/catalogue.js";
import { encryptCredential } from "../../src/cloud/credential-crypto.js";
import { CloudKeyAuthenticator, type KeyLookup, type KeyRow } from "../../src/cloud/key-authenticator.js";
import { generateApiKey, sha256Hex, type EnvironmentName } from "../../src/cloud/keys.js";
import { PROVIDER_PRESETS, type ProviderPresetId } from "../../src/cloud/provider-presets.js";
import { TenantRuntime, type CredentialRow, type CredentialSource } from "../../src/cloud/tenant-runtime.js";
import { UsageCounter } from "../../src/cloud/usage-counter.js";
import { CLOUD_ROUTING_CONFIG_PATH } from "../../src/config/env.js";
import { PriceSheet, type PriceSheetEntry } from "../../src/config/price-sheet.js";
import { ProviderRegistry } from "../../src/core/providers/provider-registry.js";
import { loadRoutingConfigFile } from "../../src/core/routing/routing.config.js";
import { InMemoryRoutingTelemetrySink, type RoutingTelemetrySink } from "../../src/observability/routing-telemetry.service.js";
import { InMemoryTelemetrySink, type TelemetrySink } from "../../src/observability/telemetry.service.js";

/** Cloud mode through the real app, without a database: stub key and credential lookups, a scripted upstream. */

export const APP_URL = "https://app.example.test";
export const MASTER_KEY = Buffer.from("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "base64");

const price = (provider: string, model: string, input: number, output: number): PriceSheetEntry => ({
  provider,
  model,
  pricing: { inputPerMillionTokens: input, outputPerMillionTokens: output, currency: "USD", version: "test", source: "test fixture", sourceUrl: "https://example.test/pricing", verifiedAt: "2026-12-17" },
});
const entry = (id: string, provider: ProviderPresetId, tier: "small" | "medium" | "large", over: Partial<CatalogueEntry> = {}): CatalogueEntry =>
  catalogueEntrySchema.parse({
    id,
    provider,
    providerModelId: id,
    displayName: id,
    capabilities: { streaming: true, toolCalling: true, jsonMode: true, vision: false },
    contextWindow: 128_000,
    priceRef: `${provider}:${id}`,
    routing: { tier, routable: true },
    verifiedAt: "2026-12-17",
    sources: ["https://example.test/models"],
    ...over,
  }) as CatalogueEntry;

/** big/small per provider: same shape, different prices. gpt-legacy is priced but not routable. */
export const testCatalogue = (): Catalogue =>
  new Catalogue(
    [
      entry("gpt-big", "openai", "large"),
      entry("gpt-small", "openai", "small"),
      entry("gpt-legacy", "openai", "medium", { routing: { tier: "medium", routable: false } }),
      entry("claude-big", "anthropic", "large"),
      entry("claude-small", "anthropic", "small"),
    ],
    new PriceSheet([
      price("openai", "gpt-big", 10, 30),
      price("openai", "gpt-small", 0.1, 0.4),
      price("openai", "gpt-legacy", 5, 15),
      price("anthropic", "claude-big", 15, 75),
      price("anthropic", "claude-small", 0.5, 2),
    ]),
  );

export interface TestTenant {
  key: string;
  row: KeyRow;
  credentials: CredentialRow[];
  providerKeys: Partial<Record<ProviderPresetId, string>>;
}

export function makeTenant(slug: string, providers: readonly ProviderPresetId[], over: Partial<KeyRow> = {}): TestTenant {
  const projectId = over.project_id ?? randomUUID();
  const providerKeys: TestTenant["providerKeys"] = {};
  const credentials = providers.map((provider): CredentialRow => {
    const id = randomUUID();
    const plaintext = `sk-${provider}-${slug}-${randomUUID()}`;
    providerKeys[provider] = plaintext;
    const enc = encryptCredential({ plaintext, credentialId: id, projectId, keyVersion: 1, key: MASTER_KEY });
    return {
      id,
      project_id: projectId,
      environment_id: null,
      provider,
      slug: provider === "custom" ? "fake" : provider,
      base_url: provider === "custom" ? "http://fake.test/v1" : null,
      max_tokens_field: null,
      ciphertext: enc.ciphertext,
      iv: enc.iv,
      auth_tag: enc.authTag,
      key_version: 1,
      last4: enc.last4,
      updated_at: new Date("2026-12-17T00:00:00Z"),
    };
  });
  const environment = (over.environment ?? "development") as EnvironmentName;
  return {
    key: generateApiKey(environment),
    providerKeys,
    credentials,
    row: {
      key_id: randomUUID(),
      project_id: projectId,
      environment_id: randomUUID(),
      environment,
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

/** One call the gateway made to a provider. */
export interface UpstreamCall {
  provider: ProviderPresetId;
  /** The provider key it carried. */
  apiKey: string | null;
  model: string;
  stream: boolean;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A valid answer in the provider's own format: 1,000 input and 100 output tokens. */
export function answer(call: UpstreamCall, text = `hello from ${call.model}`): Response {
  const anthropic = call.provider === "anthropic";
  if (!call.stream) {
    return anthropic
      ? json(200, { id: "msg_1", type: "message", role: "assistant", model: call.model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 100 } })
      : json(200, {
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1,
          model: call.model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
        });
  }
  const chunk = (o: object) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: call.model, ...o })}\n\n`;
  const body =
    chunk({ choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    chunk({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } }) +
    "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const upstreamError = (status: number, headers: Record<string, string> = {}): Response => json(status, { error: { message: "upstream says no", type: "error" } }, headers);

export interface CloudTestApp extends RoutyApp {
  calls: UpstreamCall[];
  lines: string[];
  records: InMemoryTelemetrySink["records"];
  decisions: InMemoryRoutingTelemetrySink["records"];
  usage: UsageCounter;
  tenants: TestTenant[];
  runtime: TenantRuntime;
  authenticator: CloudKeyAuthenticator;
  /** Script the next answers; default: answer(). Receives every call. */
  respond: (fn: ((call: UpstreamCall) => Response | Promise<Response>) | null) => void;
  chat: (t: Pick<TestTenant, "key">, body: Record<string, unknown>, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
  /** Wait for every decision and row of the requests so far. */
  settle: () => Promise<void>;
}

export interface CloudTestOptions {
  tenants: TestTenant[];
  catalogue?: Catalogue;
  sql?: ConstructorParameters<typeof UsageCounter>[0]["sql"];
  usage?: UsageCounter;
  telemetrySink?: TelemetrySink;
  routingSink?: RoutingTelemetrySink;
  app?: Partial<AppOptions>;
  /** Real lookups (Postgres) instead of the stubs over `tenants`. */
  lookup?: KeyLookup;
  source?: CredentialSource;
  keyTtlMs?: number;
  credentialsTtlMs?: number;
}

/** A stand-in for postgres.js: every query answers `rows`; `begin` runs its callback on the same stand-in. */
export const stubSql = (query: (...args: unknown[]) => Promise<unknown[]> = () => Promise.resolve([])) =>
  Object.assign((...args: unknown[]) => query(...args), { begin: (fn: (tx: unknown) => Promise<unknown>) => fn((...args: unknown[]) => query(...args)) }) as never;

export async function startCloudApp(opts: CloudTestOptions): Promise<CloudTestApp> {
  const calls: UpstreamCall[] = [];
  const lines: string[] = [];
  const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
  let script: ((call: UpstreamCall) => Response | Promise<Response>) | null = null;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const provider = (Object.values(PROVIDER_PRESETS).find((p) => p.baseUrl && url.startsWith(p.baseUrl))?.id ?? "custom") as ProviderPresetId;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string; stream?: boolean }) : {};
    const call: UpstreamCall = {
      provider,
      apiKey: headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
      model: body.model ?? "",
      stream: body.stream === true,
    };
    calls.push(call);
    return script ? script(call) : answer(call);
  };
  const runtime = new TenantRuntime({
    source: opts.source ?? { activeCredentials: async (p, e) => opts.tenants.find((t) => t.row.project_id === p && t.row.environment_id === e)?.credentials ?? [] },
    keys: { get: (v) => (v === 1 ? MASTER_KEY : undefined) },
    catalogue: opts.catalogue ?? testCatalogue(),
    logger,
    appUrl: APP_URL,
    timeoutMs: 5_000,
    queueTimeoutMs: 50,
    allowPrivateUpstreams: true,
    credentialsTtlMs: opts.credentialsTtlMs ?? 30_000,
    providerCacheMax: 100,
    fetchImpl,
  });
  const usage = opts.usage ?? new UsageCounter({ sql: opts.sql ?? stubSql(), logger, flushMs: 60_000 });
  const records = new InMemoryTelemetrySink();
  const decisions = new InMemoryRoutingTelemetrySink();
  const authenticator = new CloudKeyAuthenticator({
    lookup: opts.lookup ?? { findByHash: async (h) => opts.tenants.find((t) => sha256Hex(t.key) === h)?.row ?? null },
    logger,
    appUrl: APP_URL,
    cacheMax: 100,
    positiveTtlMs: opts.keyTtlMs ?? 60_000,
    negativeTtlMs: 10_000,
  });
  const routy = await buildApp({
    logger,
    routyApiKey: "unused-static-key-unused-static-key",
    cloud: true,
    authenticator,
    tenants: runtime,
    usage,
    providers: new ProviderRegistry(),
    models: [],
    telemetrySink: opts.telemetrySink ?? records,
    routingTelemetrySink: opts.routingSink ?? decisions,
    routing: loadRoutingConfigFile(CLOUD_ROUTING_CONFIG_PATH),
    ...opts.app,
  });
  return Object.assign(routy, {
    calls,
    lines,
    records: records.records,
    decisions: decisions.records,
    usage,
    tenants: opts.tenants,
    runtime,
    authenticator,
    respond: (fn: typeof script) => void (script = fn),
    chat: (t: Pick<TestTenant, "key">, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> =>
      routy.app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${t.key}`, ...headers },
        payload: { messages: [{ role: "user", content: "hi there" }], ...body },
      }),
    settle: async () => {
      await routy.telemetry.flush();
      await routy.routingTelemetry.flush();
      await routy.sessions.flush();
    },
  });
}
