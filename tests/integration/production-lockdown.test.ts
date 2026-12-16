import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, loadEnv } from "../../src/config/env.js";
import { loadRoutingConfigFile } from "../../src/core/routing/routing.config.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../helpers/mock-upstream.js";
import { post, startTestApp, type TestApp } from "../helpers/test-app.js";

const KEY = "routy-client-key-0123456789";
const ADMIN = "routy-admin-key-9876543210";

describe("production boot (#140)", () => {
  it("refuses to start in production without ROUTY_ADMIN_API_KEY", () => {
    expect(() => loadEnv({ NODE_ENV: "production", ROUTY_API_KEY: KEY, TELEMETRY_SINK: "log" })).toThrow(ConfigError);
    expect(() => loadEnv({ NODE_ENV: "production", ROUTY_API_KEY: KEY, TELEMETRY_SINK: "log" })).toThrow(/ROUTY_ADMIN_API_KEY is required/);
  });

  it("refuses an admin key equal to the client key in production", () => {
    expect(() => loadEnv({ NODE_ENV: "production", ROUTY_API_KEY: KEY, ROUTY_ADMIN_API_KEY: KEY, TELEMETRY_SINK: "log" })).toThrow(/must differ/);
  });

  it("defaults to the locked-down routing config in production", () => {
    expect(loadEnv({ NODE_ENV: "production", ROUTY_API_KEY: KEY, ROUTY_ADMIN_API_KEY: ADMIN, TELEMETRY_SINK: "log" }).ROUTING_CONFIG_PATH).toBe("config/routing.production.json");
    expect(loadEnv({ ROUTY_API_KEY: KEY, TELEMETRY_SINK: "log" }).ROUTING_CONFIG_PATH).toBe("config/routing.json");
    expect(
      loadEnv({ NODE_ENV: "production", ROUTY_API_KEY: KEY, ROUTY_ADMIN_API_KEY: ADMIN, TELEMETRY_SINK: "log", ROUTING_CONFIG_PATH: "custom.json" }).ROUTING_CONFIG_PATH,
    ).toBe("custom.json");
  });

  it("boots in production with a separate admin key, and outside production without one", () => {
    expect(loadEnv({ NODE_ENV: "production", ROUTY_API_KEY: KEY, ROUTY_ADMIN_API_KEY: ADMIN, TELEMETRY_SINK: "log" }).ROUTY_ADMIN_API_KEY).toBe(ADMIN);
    expect(() => loadEnv({ ROUTY_API_KEY: KEY, TELEMETRY_SINK: "log" })).not.toThrow();
  });
});

describe("config/routing.production.json (#140)", () => {
  const cfg = loadRoutingConfigFile("config/routing.production.json");

  it("turns every client override off", () => {
    expect(cfg.policy).toMatchObject({
      allowClientStrategy: false,
      allowClientConstraints: false,
      allowClientShadow: false,
      allowClientAffinity: false,
      allowClientFallbackModels: false,
    });
  });

  it("differs from the default config only in policy and the comment", () => {
    const dev = JSON.parse(readFileSync("config/routing.json", "utf8"));
    const prod = JSON.parse(readFileSync("config/routing.production.json", "utf8"));
    const { $comment: _c, policy: _p, ...prodRest } = prod;
    const { policy: _d, ...devRest } = dev;
    expect(prodRest).toEqual(devRest);
  });

  describe("requests under the production policy", () => {
    let up: MockUpstream;
    let app: TestApp;
    beforeAll(async () => {
      up = await startMockUpstream();
      up.setHandlers((_r, res) => sendJson(res, 200, completion({})));
      app = await startTestApp({ upstreamUrl: up.url, routing: { policy: cfg.policy } });
    });
    afterAll(async () => {
      await app?.close();
      await up?.close();
    });
    const hi = [{ role: "user", content: "hi" }];

    it("a client routing.strategy gets 400", async () => {
      const res = await post(app, { model: "auto", messages: hi, routing: { strategy: "cheapest" } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_routing_control");
    });

    it("client constraints and shadow requests get 400", async () => {
      expect((await post(app, { model: "auto", messages: hi, routing: { max_latency_ms: 1000 } })).status).toBe(400);
      expect((await post(app, { model: "nim-test", messages: hi, routing: { mode: "shadow" } })).status).toBe(400);
    });

    it("plain requests still work", async () => {
      expect((await post(app, { model: "auto", messages: hi })).status).toBe(200);
    });
  });
});
