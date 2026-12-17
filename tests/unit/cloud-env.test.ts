import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { CLOUD_ROUTING_CONFIG_PATH, ConfigError, loadEnv } from "../../src/config/env.js";
import { parseSearchPath } from "../../src/cloud/startup-checks.js";
import { loadRoutingConfigFile } from "../../src/core/routing/routing.config.js";

// Contract C6 test master key (bytes 0x00..0x1f): not a secret.
const KEY_V1 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const TOKEN = "t".repeat(40);

const cloud = (extra: Record<string, string | undefined> = {}) => ({
  ROUTY_MODE: "cloud",
  DATABASE_URL: "postgresql://routy_gateway:pw@127.0.0.1:5432/postgres",
  DATABASE_SCHEMA: "telemetry",
  ROUTY_INTERNAL_TOKEN: TOKEN,
  ROUTY_CREDENTIALS_KEY_V1: KEY_V1,
  ROUTY_DASHBOARD_URL: "https://app.example.test/",
  ...extra,
});

const errorOf = (source: Record<string, string | undefined>): string => {
  try {
    loadEnv(source);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected loadEnv to throw");
};

describe("ROUTY_MODE=cloud configuration (GW-0)", () => {
  it("loads a complete cloud env without the static keys, with the cloud defaults", () => {
    const env = loadEnv(cloud());
    expect(env.ROUTY_MODE).toBe("cloud");
    expect(env.ROUTY_API_KEY).toBeUndefined();
    expect(env.DATABASE_POOL_MAX).toBe(5);
    expect(env.DATABASE_ANALYTICS_POOL_MAX).toBe(1);
    expect(env.ROUTING_CONFIG_PATH).toBe(CLOUD_ROUTING_CONFIG_PATH);
    expect(env.ROUTY_DASHBOARD_URL).toBe("https://app.example.test");
    expect(env.credentialKeys.versions()).toEqual([1]);
    expect(env.credentialKeys.get(1)).toEqual(Buffer.from(Array.from({ length: 32 }, (_, i) => i)));
    expect(env.CLOUD_AUTH_CACHE_TTL_MS).toBe(60_000);
    expect(env.CLOUD_AUTH_NEGATIVE_TTL_MS).toBe(10_000);
    expect(env.CLOUD_CONFIG_CACHE_TTL_MS).toBe(30_000);
    expect(env.CLOUD_USAGE_FLUSH_MS).toBe(5_000);
    expect(env.CLOUD_AUTH_CACHE_MAX).toBe(50_000);
    expect(env.CLOUD_PROVIDER_CACHE_MAX).toBe(5_000);
  });

  it("keeps values the operator set over the cloud defaults", () => {
    const env = loadEnv(cloud({ DATABASE_POOL_MAX: "8", DATABASE_ANALYTICS_POOL_MAX: "2", ROUTING_CONFIG_PATH: "config/other.json" }));
    expect(env.DATABASE_POOL_MAX).toBe(8);
    expect(env.DATABASE_ANALYTICS_POOL_MAX).toBe(2);
    expect(env.ROUTING_CONFIG_PATH).toBe("config/other.json");
  });

  it("loads several credential key versions", () => {
    const env = loadEnv(cloud({ ROUTY_CREDENTIALS_KEY_V2: Buffer.alloc(32, 7).toString("base64") }));
    expect(env.credentialKeys.versions()).toEqual([1, 2]);
  });

  it.each([
    ["DATABASE_URL", { DATABASE_URL: undefined }],
    ["ROUTY_INTERNAL_TOKEN", { ROUTY_INTERNAL_TOKEN: undefined }],
    ["ROUTY_INTERNAL_TOKEN", { ROUTY_INTERNAL_TOKEN: "short-token-value" }],
    ["ROUTY_DASHBOARD_URL", { ROUTY_DASHBOARD_URL: undefined }],
    ["ROUTY_DASHBOARD_URL", { ROUTY_DASHBOARD_URL: "not a url" }],
    ["DATABASE_SCHEMA", { DATABASE_SCHEMA: undefined }],
    ["DATABASE_SCHEMA", { DATABASE_SCHEMA: "public" }],
    ["TELEMETRY_SINK", { TELEMETRY_SINK: "log" }],
    ["LOG_REQUEST_CONTENT", { LOG_REQUEST_CONTENT: "true" }],
    ["RESEARCH_PREDICTOR_SEND_TEXT", { RESEARCH_PREDICTOR_SEND_TEXT: "true" }],
    ["ROUTY_CREDENTIALS_KEY_V1", { ROUTY_CREDENTIALS_KEY_V1: undefined }],
  ])("refuses to start when %s is wrong or missing", (name, extra) => {
    expect(errorOf(cloud(extra))).toContain(name);
  });

  it("names a bad credential key without printing its value", () => {
    const shortKey = Buffer.alloc(16, 9).toString("base64");
    const msg = errorOf(cloud({ ROUTY_CREDENTIALS_KEY_V3: shortKey, ROUTY_CREDENTIALS_KEY_V4: "not*base64!" }));
    expect(msg).toContain("ROUTY_CREDENTIALS_KEY_V3");
    expect(msg).toContain("ROUTY_CREDENTIALS_KEY_V4");
    expect(msg).toContain("exactly 32 bytes");
    expect(msg).not.toContain(shortKey);
    expect(msg).not.toContain("not*base64!");
  });

  it("never prints the internal token or credential keys in errors", () => {
    const msg = errorOf(cloud({ ROUTY_INTERNAL_TOKEN: "secret-but-short", DATABASE_SCHEMA: undefined }));
    expect(msg).not.toContain("secret-but-short");
    expect(msg).not.toContain(KEY_V1);
  });

  it("does not serialise or print the credential keys", () => {
    const env = loadEnv(cloud());
    const hex = env.credentialKeys.get(1)!.toString("hex");
    for (const out of [JSON.stringify(env), inspect(env, { depth: 5 })]) {
      expect(out).not.toContain(KEY_V1);
      expect(out).not.toContain(hex);
    }
    expect(JSON.stringify(env.credentialKeys)).toBe('{"versions":[1]}');
  });

  it("ignores the static keys and the provider env vars, and reports which are set", () => {
    const env = loadEnv(cloud({ ROUTY_API_KEY: "short", ROUTY_ADMIN_API_KEY: "x", OPENAI_API_KEY: "sk-x", PROVIDERS_CONFIG_PATH: "providers.json" }));
    expect(env.ignoredInCloud.auth).toEqual(["ROUTY_API_KEY", "ROUTY_ADMIN_API_KEY"]);
    expect(env.ignoredInCloud.providers).toEqual(["OPENAI_API_KEY", "PROVIDERS_CONFIG_PATH"]);
  });

  it("does not require a separate admin key in production", () => {
    expect(loadEnv(cloud({ NODE_ENV: "production" })).NODE_ENV).toBe("production");
  });

  it("rejects an unknown ROUTY_MODE", () => {
    expect(errorOf(cloud({ ROUTY_MODE: "Cloud" }))).toContain("ROUTY_MODE");
  });
});

describe("ROUTY_ALLOW_PRIVATE_UPSTREAMS", () => {
  it("is allowed outside production and refused in production, in either mode", () => {
    expect(loadEnv(cloud({ ROUTY_ALLOW_PRIVATE_UPSTREAMS: "true" })).ROUTY_ALLOW_PRIVATE_UPSTREAMS).toBe(true);
    expect(errorOf(cloud({ ROUTY_ALLOW_PRIVATE_UPSTREAMS: "true", NODE_ENV: "production" }))).toContain("ROUTY_ALLOW_PRIVATE_UPSTREAMS");
    const selfhosted = { ROUTY_API_KEY: "k".repeat(20), ROUTY_ADMIN_API_KEY: "a".repeat(20), TELEMETRY_SINK: "log", NODE_ENV: "production" };
    expect(errorOf({ ...selfhosted, ROUTY_ALLOW_PRIVATE_UPSTREAMS: "1" })).toContain("ROUTY_ALLOW_PRIVATE_UPSTREAMS");
  });
});

describe("selfhosted mode is unchanged (ROUTY_MODE unset)", () => {
  const base = { ROUTY_API_KEY: "routy-test-key-0123456789", TELEMETRY_SINK: "log" };

  it("keeps today's defaults and ignores every cloud variable", () => {
    const env = loadEnv({ ...base, ROUTY_CREDENTIALS_KEY_V1: "garbage", ROUTY_INTERNAL_TOKEN: "x", LOG_REQUEST_CONTENT: "true" });
    expect(env.ROUTY_MODE).toBe("selfhosted");
    expect(env.DATABASE_POOL_MAX).toBe(10);
    expect(env.DATABASE_ANALYTICS_POOL_MAX).toBe(2);
    expect(env.DATABASE_SCHEMA).toBeUndefined();
    expect(env.ROUTING_CONFIG_PATH).toBe("config/routing.json");
    expect(env.LOG_REQUEST_CONTENT).toBe(true);
    expect(env.credentialKeys.size).toBe(0);
    expect(env.ignoredInCloud).toEqual({ auth: [], providers: [] });
  });

  it("still requires ROUTY_API_KEY with the same messages", () => {
    expect(errorOf({ TELEMETRY_SINK: "log" })).toContain("ROUTY_API_KEY is required");
    expect(errorOf({ ROUTY_API_KEY: "short", TELEMETRY_SINK: "log" })).toContain("ROUTY_API_KEY must be at least 16 characters");
    expect(errorOf({ ...base, ROUTY_ADMIN_API_KEY: "short" })).toContain("ROUTY_ADMIN_API_KEY must be at least 16 characters");
  });

  it("applies DATABASE_SCHEMA only when set, and validates it", () => {
    expect(loadEnv({ ...base, DATABASE_SCHEMA: "routy" }).DATABASE_SCHEMA).toBe("routy");
    expect(errorOf({ ...base, DATABASE_SCHEMA: "Bad-Name" })).toContain("DATABASE_SCHEMA");
  });
});

describe("cloud startup helpers", () => {
  it("parses search_path as Postgres reports it", () => {
    expect(parseSearchPath("telemetry")).toEqual(["telemetry"]);
    expect(parseSearchPath('"$user", public')).toEqual(["$user", "public"]);
    expect(parseSearchPath("")).toEqual([]);
  });

  it("config/routing.cloud.json parses and locks out client overrides", () => {
    const cfg = loadRoutingConfigFile(CLOUD_ROUTING_CONFIG_PATH);
    // Both differ from the defaults (fixed, 0.1), so they prove the file was read.
    expect(cfg.explicitModelMode).toBe("shadow");
    expect(cfg.shadowSampleRate).toBe(1);
    expect(cfg.safeDefaultModel).toBeUndefined();
    expect(cfg.policy).toMatchObject({ allowClientStrategy: false, allowClientConstraints: false, allowClientShadow: false });
  });
});
