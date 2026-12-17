import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloudAnalyticsService } from "../../src/analytics/cloud-analytics.service.js";
import { Catalogue, catalogueEntrySchema, type CatalogueEntry } from "../../src/cloud/catalogue.js";
import { PriceSheet } from "../../src/config/price-sheet.js";
import { inferenceRequests, projectLimitEvents, projectUsageDaily, apiKeyUsageDaily, routingDecisions } from "../../src/database/schema.js";
import { makeTenant, startCloudApp, type CloudTestApp } from "../helpers/cloud-app.js";
import { createCloudDatabase, type CloudDatabase } from "../helpers/cloud-db.js";

/**
 * GW-6: the internal API (contract C12) on Postgres as routy_gateway.
 *
 * tests/fixtures/internal-api/*.json are the exact answers for the fixed data below, and become
 * the dashboard's mock data, so they are checked twice: each endpoint must answer its fixture,
 * and each fixture must have the fields and types of the JSON in docs/CLOUD_CONTRACT.md itself.
 * After a deliberate change: UPDATE_FIXTURES=1 npx vitest run tests/contracts/internal-api.pg.test.ts
 */

const url = process.env["TEST_DATABASE_URL"];
const FIXTURES = "tests/fixtures/internal-api";
const TOKEN = "internal-test-token-0123456789abcdef";
const NOW = Date.parse("2026-12-27T10:30:00Z");

const P = "0b6f1f0e-3a57-4c1e-9d42-6a1f2b3c4d01";
const OTHER = "0b6f1f0e-3a57-4c1e-9d42-6a1f2b3c4d02";
const UNKNOWN = "0b6f1f0e-3a57-4c1e-9d42-6a1f2b3c4dff";
const ENV = { production: "1c7a2e1f-4b68-4d2f-8e53-7b2a3c4d5e01", development: "1c7a2e1f-4b68-4d2f-8e53-7b2a3c4d5e03", other: "1c7a2e1f-4b68-4d2f-8e53-7b2a3c4d5e09" };
const KEY = { production: "2d8b3f2a-5c79-4e3a-9f64-8c3b4d5e6f01", development: "2d8b3f2a-5c79-4e3a-9f64-8c3b4d5e6f03", other: "2d8b3f2a-5c79-4e3a-9f64-8c3b4d5e6f09" };

const priced = (provider: string, model: string, input: number, output: number, extra: object = {}) => ({
  provider,
  model,
  pricing: { inputPerMillionTokens: input, outputPerMillionTokens: output, ...extra, currency: "USD" as const, version: "fixture", source: "fixture", sourceUrl: "https://example.test/pricing", verifiedAt: "2026-12-16" },
});
const entry = (e: Partial<CatalogueEntry> & Pick<CatalogueEntry, "id" | "provider" | "displayName">): CatalogueEntry =>
  catalogueEntrySchema.parse({
    providerModelId: e.id,
    capabilities: { streaming: true, toolCalling: true, jsonMode: true, vision: true },
    contextWindow: 128_000,
    priceRef: null,
    routing: { tier: "medium", routable: false },
    verifiedAt: "2026-12-16",
    sources: ["https://example.test/models"],
    ...e,
  }) as CatalogueEntry;
/** Three entries of the kinds the dashboard must handle: priced and routable, with cache prices, and unpriced. */
const catalogue = new Catalogue(
  [
    entry({ id: "gpt-4o-mini", provider: "openai", displayName: "GPT-4o mini", priceRef: "openai:gpt-4o-mini", aliases: ["gpt-4o-mini-2024-07-18"], routing: { tier: "small", routable: true } }),
    entry({ id: "claude-haiku-4-5", provider: "anthropic", displayName: "Claude Haiku 4.5", priceRef: "anthropic:claude-haiku-4-5", routing: { tier: "small", routable: true } }),
    entry({ id: "claude-opus-5", provider: "anthropic", displayName: "Claude Opus 5" }),
  ],
  new PriceSheet([
    priced("openai", "gpt-4o-mini", 0.15, 0.6, { cacheReadPerMillionTokens: 0.075 }),
    priced("anthropic", "claude-haiku-4-5", 1, 5, { cacheReadPerMillionTokens: 0.1, cacheWritePerMillionTokens: 1.25 }),
  ]),
);

interface Sample {
  id: number;
  at: string;
  env?: keyof typeof ENV;
  requested?: string;
  served?: string | null;
  provider?: string | null;
  tokens?: [input: number, output: number, cached: number] | null;
  cost?: number | null;
  latency?: number;
  ttft?: number | null;
  tag?: string | null;
  format?: "chat_completions" | "responses" | "messages";
  error?: [status: number, code: string];
  /** The routing decision: what was selected, and the stored cost delta. */
  decision?: { mode: "shadow" | "intelligent"; selected: string | null; delta?: number | null; fallback?: boolean };
}
const SAMPLES: Sample[] = [
  { id: 1, at: "2026-12-20T23:00:00Z", decision: { mode: "shadow", selected: "gpt-4o-mini", delta: -0.004 } }, // before the 7d window
  { id: 2, at: "2026-12-23T08:15:00Z", tokens: [2000, 500, 0], cost: 0.01, latency: 1500, tag: "search", decision: { mode: "shadow", selected: "gpt-4o-mini", delta: -0.0094 } },
  { id: 3, at: "2026-12-26T18:05:00Z", tokens: [1200, 300, 0], cost: 0.006, latency: 900, tag: "support-bot", decision: { mode: "shadow", selected: "gpt-4o", delta: 0 } },
  { id: 4, at: "2026-12-27T06:10:30Z", tokens: [4000, 800, 1024], cost: 0.0168, latency: 2100, ttft: 420, tag: "support-bot", decision: { mode: "shadow", selected: "gpt-4o-mini", delta: -0.01572 } },
  { id: 5, at: "2026-12-27T06:40:00Z", format: "messages", requested: "claude-haiku-4-5", served: "claude-haiku-4-5", provider: "anthropic", tokens: [900, 120, 0], cost: 0.0015, latency: 640, decision: { mode: "shadow", selected: null } },
  { id: 6, at: "2026-12-27T08:00:00Z", requested: "auto", served: "gpt-4o-mini", tokens: [700, 90, 0], cost: 0.000159, latency: 480, ttft: 150, format: "responses", decision: { mode: "intelligent", selected: "gpt-4o-mini", fallback: true } },
  { id: 7, at: "2026-12-27T08:20:00Z", tokens: null, cost: null, latency: 30_000, error: [504, "provider_timeout"], decision: { mode: "shadow", selected: "gpt-4o-mini", delta: null } },
  { id: 8, at: "2026-12-27T09:02:00Z", env: "development", requested: "fake/any-model", served: "fake/any-model", provider: "fake", tokens: [10, 7, 0], cost: null, latency: 35, ttft: 12, tag: "smoke" }, // passthrough
  { id: 9, at: "2026-12-27T09:30:00Z", env: "development", requested: "no-such-model", served: null, provider: null, tokens: null, cost: null, latency: 2, error: [400, "model_not_found"] },
  { id: 10, at: "2026-12-27T10:00:00Z", env: "other", tag: "other-tenant", tokens: [1, 1, 0], cost: 99, decision: { mode: "shadow", selected: "gpt-4o-mini", delta: -50 } }, // another tenant
];

async function seed(db: CloudDatabase): Promise<void> {
  const sql = db.dashboard;
  const [org] = await sql<{ id: string }[]>`insert into control.orgs (name, plan) values ('Fixture org', 'free') returning id`;
  await sql`insert into control.projects (id, org_id, name, slug) values (${P}, ${org!.id}, 'demo', 'demo'), (${OTHER}, ${org!.id}, 'other', 'other')`;
  await sql`insert into control.environments (id, project_id, name) values
    (${ENV.production}, ${P}, 'production'), (${ENV.development}, ${P}, 'development'), (${ENV.other}, ${OTHER}, 'production')`;

  const { db: orm } = db.gateway;
  for (const s of SAMPLES) {
    const env = s.env ?? "production";
    const at = new Date(s.at);
    const tenant = { projectId: env === "other" ? OTHER : P, environmentId: ENV[env], apiKeyId: KEY[env] };
    const requestId = `req_${String(s.id).padStart(32, "0")}`;
    const served = s.served === undefined ? "gpt-4o" : s.served;
    const tokens = s.tokens === undefined ? ([100, 10, 0] as const) : s.tokens;
    const cost = s.cost === undefined ? 0.0005 : s.cost;
    await orm.insert(inferenceRequests).values({
      requestId,
      requestedModel: s.requested ?? "gpt-4o",
      resolvedModel: served,
      providerId: s.provider === undefined ? "openai" : s.provider,
      streaming: s.ttft !== undefined,
      status: s.error ? "error" : "success",
      httpStatus: s.error?.[0] ?? 200,
      errorCode: s.error?.[1] ?? null,
      usageSource: tokens ? "provider" : "unavailable",
      inputTokens: tokens?.[0] ?? null,
      outputTokens: tokens?.[1] ?? null,
      cachedInputTokens: tokens?.[2] ?? null,
      latencyMs: s.latency ?? 700,
      timeToFirstTokenMs: s.ttft ?? null,
      estimatedCostUsd: cost,
      costStatus: cost !== null ? "estimated" : served === "gpt-4o" ? "usage_unavailable" : "pricing_unknown",
      apiFormat: s.format ?? "chat_completions",
      tag: s.tag ?? null,
      startedAt: at,
      createdAt: at,
      ...tenant,
    });
    if (!s.decision) continue;
    const { mode, selected, delta = null, fallback = false } = s.decision;
    await orm.insert(routingDecisions).values({
      decisionId: `rd_${String(s.id).padStart(32, "0")}`,
      requestId,
      mode,
      strategy: "balanced",
      requestedModel: s.requested ?? "gpt-4o",
      selectedModel: selected,
      executedModel: served,
      fallbackOccurred: fallback,
      shadowAgreement: mode === "shadow" && selected ? selected === served : null,
      shadowCostDeltaUsd: delta,
      inferenceStatus: s.error ? "error" : "success",
      actualCostUsd: cost,
      createdAt: at,
      ...tenant,
    });
  }
  const usage = (day: string, env: keyof typeof ENV, v: Partial<typeof projectUsageDaily.$inferInsert>) => ({ projectId: env === "other" ? OTHER : P, environmentId: ENV[env], day, ...v });
  await orm.insert(projectUsageDaily).values([
    usage("2026-12-20", "production", { requests: 9, analysedRequests: 9, unanalysedRequests: 1000, unanalysedCostUsd: "1000", proxiedRequests: 1000 }), // before the 7d window
    usage("2026-12-26", "production", { requests: 1, analysedRequests: 1, costUsd: "0.006", proxiedRequests: 12 }),
    usage("2026-12-27", "production", { requests: 5321, analysedRequests: 5000, unanalysedRequests: 321, inputTokens: 1_830_000, outputTokens: 240_000, cachedInputTokens: 1024, costUsd: "3.4", unanalysedCostUsd: "0.2", proxiedRequests: 4 }),
    usage("2026-12-27", "development", { requests: 21, analysedRequests: 21, inputTokens: 10, outputTokens: 7, costUsd: "0.012" }),
    usage("2026-12-27", "other", { requests: 10, analysedRequests: 10, costUsd: "99", proxiedRequests: 77 }),
  ]);
  await orm.insert(projectLimitEvents).values([
    { projectId: P, day: "2026-12-27", kind: "warning", occurredAt: new Date("2026-12-27T06:10:44Z") },
    { projectId: P, day: "2026-12-27", kind: "exceeded", occurredAt: new Date("2026-12-27T09:02:13Z") },
    { projectId: OTHER, day: "2026-12-27", kind: "blocked", occurredAt: new Date("2026-12-27T09:00:00Z") },
  ]);
  await orm.insert(apiKeyUsageDaily).values([
    { keyId: KEY.production, projectId: P, day: "2026-12-26", requests: 1, lastUsedAt: new Date("2026-12-26T18:05:00Z") },
    { keyId: KEY.production, projectId: P, day: "2026-12-27", requests: 5321, lastUsedAt: new Date("2026-12-27T10:29:58Z") },
    { keyId: KEY.development, projectId: P, day: "2026-12-26", requests: 3, lastUsedAt: new Date("2026-12-26T11:00:00Z") },
    { keyId: KEY.other, projectId: OTHER, day: "2026-12-27", requests: 10, lastUsedAt: new Date("2026-12-27T10:00:00Z") },
  ]);
}

/** Every JSON example in the contract's C12, by endpoint. */
function contractExamples(): Record<string, unknown> {
  const c12 = /^## C12\.[\s\S]*?(?=^## C13\.)/m.exec(readFileSync("docs/CLOUD_CONTRACT.md", "utf8"))![0];
  const examples = [...c12.matchAll(/\*\*(\d)\. `[A-Z]+ [^`]*`\*\*[^\n]*\n```json\n([\s\S]*?)```/g)].map((m) => [m[1]!, JSON.parse(m[2]!) as unknown] as const);
  return { ...Object.fromEntries(examples), 7: { accepted: true } };
}

/** Fields C12 says may be null, or that are null in its examples. */
const NULLABLE = new Set(
  (
    "limit warning_at exceeded_at blocked_at p50_latency_ms p95_latency_ms tag next_cursor price_verified_at " +
    "input_usd_per_mtok output_usd_per_mtok cached_input_usd_per_mtok cache_write_usd_per_mtok " +
    "served_model provider error_code input_tokens output_tokens cached_input_tokens cost_usd ttft_ms shadow_model shadow_saving_usd"
  ).split(" "),
);

/** Same field names and types, at every depth. Returns the differences. */
function shapeDiff(actual: unknown, example: unknown, path = "$"): string[] {
  if (Array.isArray(example)) {
    if (!Array.isArray(actual)) return [`${path}: expected an array`];
    return example.length === 0 || typeof example[0] !== "object" ? [] : actual.flatMap((a, i) => shapeDiff(a, example[0], `${path}[${i}]`));
  }
  if (example !== null && typeof example === "object") {
    if (actual === null || typeof actual !== "object") return [`${path}: expected an object`];
    const [have, want] = [Object.keys(actual), Object.keys(example)];
    return [
      ...want.filter((k) => !have.includes(k)).map((k) => `${path}.${k}: missing`),
      ...have.filter((k) => !want.includes(k)).map((k) => `${path}.${k}: not in the contract`),
      ...want.filter((k) => have.includes(k)).flatMap((k) => shapeDiff((actual as Record<string, unknown>)[k], (example as Record<string, unknown>)[k], `${path}.${k}`)),
    ];
  }
  const field = path.split(".").at(-1)!;
  if (actual === null) return NULLABLE.has(field) ? [] : [`${path}: null`];
  return example === null || typeof actual === typeof example ? [] : [`${path}: ${typeof actual}, expected ${typeof example}`];
}

describe.skipIf(!url)("internal API (contract C12)", () => {
  let db: CloudDatabase;
  let cloud: CloudTestApp;
  const tenant = makeTenant("caller", ["openai"]);
  const call = (path: string, opts: { method?: "GET" | "DELETE"; token?: string | null } = {}): Promise<LightMyRequestResponse> =>
    cloud.app.inject({ method: opts.method ?? "GET", url: `/internal/v1${path}`, headers: opts.token === null ? {} : { authorization: `Bearer ${opts.token ?? TOKEN}` } });

  beforeAll(async () => {
    db = await createCloudDatabase(url!, "routy_cloud_internal_test");
    await seed(db);
    cloud = await startCloudApp({ tenants: [tenant], catalogue, app: { internalApi: { token: TOKEN, analytics: new CloudAnalyticsService(db.gateway, () => NOW) } } });
  }, 60_000);
  afterAll(async () => {
    await cloud?.app.close();
    await db?.close();
  });

  const ENDPOINTS: Array<[fixture: string, contract: string, path: string, method?: "DELETE"]> = [
    ["capabilities", "1", "/capabilities"],
    ["catalogue", "2", "/catalogue"],
    ["usage", "3", `/projects/${P}/usage`],
    ["overview-24h", "4", `/projects/${P}/overview?window=24h`],
    ["overview-7d", "4", `/projects/${P}/overview?window=7d`],
    ["overview-empty", "4", `/projects/${UNKNOWN}/overview?window=7d`],
    ["requests", "5", `/projects/${P}/requests?limit=6`],
    ["keys-usage", "6", `/projects/${P}/keys-usage`],
    ["delete-data", "7", `/projects/${UNKNOWN}/data`, "DELETE"],
    ["admin-usage", "8", "/admin/usage"],
  ];

  it.each(ENDPOINTS)("%s answers its fixture, which has the contract's fields and types", async (fixture, number, path, method) => {
    const res = await call(path, method ? { method } : {});
    expect(res.statusCode, res.body).toBe(method === "DELETE" ? 202 : 200);
    expect(res.headers["content-type"]).toContain("application/json");
    const file = `${FIXTURES}/${fixture}.json`;
    if (process.env["UPDATE_FIXTURES"]) {
      if (!existsSync(FIXTURES)) mkdirSync(FIXTURES, { recursive: true });
      writeFileSync(file, `${JSON.stringify(res.json(), null, 2)}\n`);
    }
    const expected: unknown = JSON.parse(readFileSync(file, "utf8"));
    expect(res.json()).toEqual(expected);
    expect(shapeDiff(expected, contractExamples()[number])).toEqual([]);
  });

  it("the contract has an example for each of the 8 endpoints", () => {
    expect(Object.keys(contractExamples()).sort()).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
  });

  it("overview: the numbers behind the fixture", async () => {
    const o = (await call(`/projects/${P}/overview?window=24h`)).json();
    expect(o.window).toEqual({ from: "2026-12-26T11:00:00.000Z", to: "2026-12-27T10:30:00.000Z", bucket: "hour" });
    expect(o.series).toHaveLength(24);
    expect(o.series.reduce((s: number, b: { requests: number }) => s + b.requests, 0)).toBe(o.totals.requests);
    expect(o.totals).toMatchObject({ requests: 7, errors: 2, unpriced_requests: 1 });
    expect(o.shadow).toMatchObject({ decisions: 4, would_switch: 2, estimated_saving_usd: 0.01572, top_moves: [{ from: "gpt-4o", to: "gpt-4o-mini", requests: 2, estimated_saving_usd: 0.01572 }] });
    expect(o.shadow.estimated_saving_pct).toBeCloseTo(0.01572 / (0.006 + 0.0168 + 0.0015), 5);
    expect(o.routing).toMatchObject({ routed_requests: 1, served_other_model: 0, fallbacks: 1 });
    expect(o.by_tag.at(-1)).toMatchObject({ tag: null, requests: 4 });
    // From the daily totals of both days the window touches.
    expect([o.unanalysed_requests, o.unanalysed_cost_usd, o.proxied_requests]).toEqual([321, 0.2, 16]);

    const dev = (await call(`/projects/${P}/overview?window=24h&environment_id=${ENV.development.toUpperCase()}`)).json();
    expect(dev.totals).toMatchObject({ requests: 2, errors: 1, unpriced_requests: 1 });
    expect([dev.unanalysed_requests, dev.proxied_requests]).toEqual([0, 0]);
    expect((await call(`/projects/${P}/overview?window=30d`)).json().series).toHaveLength(30);
  });

  it("requests: modes, filters, and pages that neither skip nor repeat", async () => {
    const list = async (query: string) => (await call(`/projects/${P}/requests${query}`)).json() as { items: Record<string, unknown>[]; next_cursor: string | null };
    const all = await list("");
    expect(all.next_cursor).toBeNull();
    expect(all.items.map((i) => [Number(String(i.request_id).slice(4)), i.mode])).toEqual([
      [9, "passthrough"],
      [8, "passthrough"],
      [7, "shadow"],
      [6, "routed"],
      [5, "shadow"],
      [4, "shadow"],
      [3, "shadow"],
      [2, "shadow"],
      [1, "shadow"],
    ]);
    const paged: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof list>> = await list(`?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.items.length).toBeLessThanOrEqual(2);
      paged.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);
    expect(paged).toEqual(all.items);

    const ids = async (query: string) => (await list(query)).items.map((i) => Number(String(i.request_id).slice(4)));
    expect(await ids(`?environment_id=${ENV.development}`)).toEqual([9, 8]);
    expect(await ids("?status=error")).toEqual([9, 7]);
    expect(await ids("?tag=support-bot")).toEqual([4, 3]);
    expect(await ids("?model=gpt-4o-mini")).toEqual([6]);
    expect(await ids("?model=auto")).toEqual([6]);
  });

  it("usage: any day, the project's own limit, and zeros for a day without traffic", async () => {
    expect((await call(`/projects/${P}/usage?day=2026-12-26`)).json()).toMatchObject({ requests: 1, state: "ok", warning_at: null, resets_at: "2026-12-27T00:00:00.000Z" });
    expect((await call(`/projects/${P}/usage?day=2025-01-01`)).json()).toMatchObject({ limit: 5000, requests: 0, state: "ok", by_environment: [] });
    await db.dashboard`update control.projects set daily_request_limit = 100 where id = ${P}`;
    try {
      expect((await call(`/projects/${P}/usage`)).json()).toMatchObject({ limit: 100, state: "blocked" });
    } finally {
      await db.dashboard`update control.projects set daily_request_limit = null where id = ${P}`;
    }
  });

  it("one project's id never returns another's data; an unknown id is zeros, not an error", async () => {
    for (const path of ["usage", "overview?window=30d", "requests", "keys-usage"]) {
      const mine = (await call(`/projects/${P}/${path}`)).body;
      for (const secret of [OTHER, ENV.other, KEY.other, "other-tenant"]) expect(mine, path).not.toContain(secret);
      const theirs = (await call(`/projects/${OTHER}/${path}`)).body;
      for (const secret of [P, ENV.production, KEY.production, "support-bot"]) expect(theirs, path).not.toContain(secret);
      expect((await call(`/projects/${UNKNOWN}/${path}`)).statusCode, path).toBe(200);
    }
    // An environment of another project matches nothing.
    expect((await call(`/projects/${P}/requests?environment_id=${ENV.other}`)).json()).toEqual({ items: [], next_cursor: null });
    expect((await call(`/projects/${P}/overview?environment_id=${ENV.other}`)).json().totals.requests).toBe(0);
    expect((await call(`/projects/${UNKNOWN}/usage`)).json()).toMatchObject({ limit: null, requests: 0, state: "ok", by_environment: [] });
  });

  it("a purge is recorded for the retention job, and asking again reopens it", async () => {
    const rows = () => db.gateway.sql`select done_at from project_purges where project_id = ${OTHER}`;
    expect((await call(`/projects/${OTHER}/data`, { method: "DELETE" })).statusCode).toBe(202);
    await db.gateway.sql`update project_purges set done_at = now() where project_id = ${OTHER}`;
    expect((await call(`/projects/${OTHER}/data`, { method: "DELETE" })).statusCode).toBe(202);
    expect((await rows()).map((r) => r["done_at"])).toEqual([null]);
  });

  it("needs the internal token: not none, not a wrong one, not a tenant key; and tenants can't use it", async () => {
    for (const token of [null, "", "wrong", `${TOKEN}x`, TOKEN.slice(0, -1), tenant.key]) {
      for (const path of ["/capabilities", `/projects/${P}/usage`, "/nope"]) {
        const res = await call(path, { token });
        expect([res.statusCode, res.json().error.code], `${token} ${path}`).toEqual([401, "unauthorized"]);
      }
    }
    expect((await cloud.app.inject({ method: "GET", url: "/v1/models", headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(401);
    expect(cloud.lines.join("")).not.toContain(TOKEN);
  });

  it("400 for bad parameters, 404 for unknown routes, in its own error shape", async () => {
    const bad = [
      "/projects/not-a-uuid/usage",
      `/projects/${P}/usage?day=2026-02-30`,
      `/projects/${P}/usage?day=yesterday`,
      `/projects/${P}/overview?window=1y`,
      `/projects/${P}/overview?environment_id=x`,
      `/projects/${P}/requests?limit=0`,
      `/projects/${P}/requests?limit=201`,
      `/projects/${P}/requests?cursor=${Buffer.from("2026-12-27T00:00:00.000000Z,1; drop table x").toString("base64url")}`,
      `/projects/${P}/requests?status=ok`,
      "/admin/usage?day=1",
    ];
    for (const path of bad) {
      const res = await call(path);
      expect([res.statusCode, res.json().error.code], path).toEqual([400, "invalid_request"]);
      expect(Object.keys(res.json())).toEqual(["error"]);
      expect(Object.keys(res.json().error)).toEqual(["code", "message"]);
    }
    const missing = await call("/projects");
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, "not_found"]);
  });
});
