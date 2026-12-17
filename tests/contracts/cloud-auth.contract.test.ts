import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type RoutyApp } from "../../src/app.js";
import { CloudKeyAuthenticator, type KeyLookup, type KeyRow } from "../../src/cloud/key-authenticator.js";
import { sha256Hex } from "../../src/cloud/keys.js";
import { ProviderRegistry } from "../../src/core/providers/provider-registry.js";
import { InMemoryTelemetrySink } from "../../src/observability/telemetry.service.js";

// Contract C11.2 (cloud 404s) and C11.5 (exact error strings), through the real app in cloud mode.

const APP = "https://app.example.test";
const KEY = "rty_dev_Ab3xQ9mZ7kLp2RtV8nWc4YhJ6sDf1GuE";
const KEY_HASH = sha256Hex(KEY);
const ROW: KeyRow = {
  key_id: "aaaaaaaa-0000-4000-8000-000000000001",
  project_id: "bbbbbbbb-0000-4000-8000-000000000001",
  environment_id: "cccccccc-0000-4000-8000-000000000001",
  environment: "development",
  mode: "shadow",
  strategy: "balanced",
  daily_spend_cap_usd: null,
  org_id: "dddddddd-0000-4000-8000-000000000001",
  project_slug: "demo",
  daily_request_limit: null,
  effective_plan: "pro",
};

const lookup: KeyLookup & { down: boolean } = { down: false, async findByHash(h: string) { if (this.down) throw new Error("connect ECONNREFUSED"); return h === KEY_HASH ? ROW : null; } };
const lines: string[] = [];
let routy: RoutyApp;

beforeAll(async () => {
  const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
  routy = await buildApp({
    logger,
    routyApiKey: "unused-static-key-unused-static-key",
    cloud: true,
    authenticator: new CloudKeyAuthenticator({ lookup, logger, appUrl: APP, cacheMax: 100, positiveTtlMs: 60_000, negativeTtlMs: 10_000 }),
    providers: new ProviderRegistry(),
    models: [],
    telemetrySink: new InMemoryTelemetrySink(),
  });
});
afterAll(async () => {
  await routy.app.close();
});
beforeEach(() => {
  lookup.down = false;
  lines.length = 0;
});

const auth = (key: string) => ({ authorization: `Bearer ${key}` });
const INVALID = `Invalid Routy API key. Create one at ${APP}/projects`;

describe("cloud mode: key authentication", () => {
  it("accepts a live key on Authorization and on x-api-key", async () => {
    expect((await routy.app.inject({ method: "GET", url: "/v1/models", headers: auth(KEY) })).statusCode).toBe(200);
    expect((await routy.app.inject({ method: "GET", url: "/v1/models", headers: { "x-api-key": KEY } })).statusCode).toBe(200);
  });

  it.each([
    ["missing", {}],
    ["malformed", auth("sk-not-a-routy-key-000000")],
    ["unknown", auth("rty_dev_" + "z".repeat(32))],
    ["self-hosted style", auth("routy-integration-test-key-000")],
  ])("401 invalid_api_key for a %s key, exact message", async (_n, headers) => {
    const res = await routy.app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload: { model: "x", messages: [] } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatchObject({ type: "authentication_error", code: "invalid_api_key", message: INVALID });
  });

  it("uses the Anthropic envelope on /v1/messages", async () => {
    const res = await routy.app.inject({ method: "POST", url: "/v1/messages", headers: { "x-api-key": "rty_dev_" + "z".repeat(32) }, payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ type: "error", error: { type: "authentication_error", message: INVALID, routy_code: "invalid_api_key" } });
  });

  it("503 service_unavailable with Retry-After: 5 when the database is down and the key isn't cached", async () => {
    lookup.down = true;
    const key = "rty_stg_" + "y".repeat(32);
    const res = await routy.app.inject({ method: "GET", url: "/v1/models", headers: auth(key) });
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
    expect(res.json().error).toMatchObject({ type: "service_unavailable_error", code: "service_unavailable", message: "Routy can't verify keys right now; retry shortly." });
    const anthropic = await routy.app.inject({ method: "POST", url: "/v1/messages", headers: { "x-api-key": key }, payload: {} });
    expect(anthropic.statusCode).toBe(503);
    expect(anthropic.headers["retry-after"]).toBe("5");
    expect(anthropic.json().error).toMatchObject({ routy_code: "service_unavailable", message: "Routy can't verify keys right now; retry shortly." });
  });

  it("tags request logs with project_id, environment and key_id, never the key or its hash", async () => {
    await routy.app.inject({ method: "GET", url: "/v1/models", headers: auth(KEY) });
    await routy.app.inject({ method: "GET", url: "/v1/models", headers: auth("rty_dev_" + "w".repeat(32)) });
    const completed = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === "request completed" && l.key_id);
    expect(completed).toMatchObject({ project_id: ROW.project_id, environment: "development", key_id: ROW.key_id });
    const all = lines.join("\n");
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(KEY_HASH);
    expect(all).not.toContain(KEY_HASH.slice(0, 12));
    expect(all).not.toContain("w".repeat(32));
  });
});

describe("cloud mode: global routes are 404 (C11.2), even with a valid key", () => {
  it.each([
    ["GET", "/health/providers"],
    ["GET", "/v1/analytics/routing/summary"],
    ["GET", "/v1/analytics/sessions"],
    ["GET", "/v1/analytics"],
    ["POST", "/v1/routing/explain"],
    ["POST", "/v1/routing/session/explain"],
    ["DELETE", "/v1/routing/sessions/abc"],
    ["GET", "/v1/routing/strategies"],
    ["GET", "/v1/routing/models"],
    ["GET", "/v1/routing/quality"],
  ] as const)("%s %s", async (method, url) => {
    const res = await routy.app.inject({ method, url, headers: auth(KEY), ...(method === "POST" ? { payload: {} } : {}) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: "not_found" });
  });

  it("keeps /health public", async () => {
    expect((await routy.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });
});
