import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { CloudKeyAuthenticator, type KeyLookup, type KeyRow } from "../../src/cloud/key-authenticator.js";
import { API_KEY_PATTERN, apiKeyShortForm, displayPrefix, generateApiKey, randomBase62, sha256Hex } from "../../src/cloud/keys.js";
import { TtlLruCache } from "../../src/cloud/lru-cache.js";
import { effectiveDailyRequestLimit } from "../../src/cloud/plans.js";
import { RetryAfterError, RoutyError } from "../../src/utils/errors.js";

// Contract C5 test vectors: the dashboard's tests use the same values.
const VECTOR_KEY = "rty_dev_Ab3xQ9mZ7kLp2RtV8nWc4YhJ6sDf1GuE";
const VECTOR_KEY_HASH = "c6a643c2bd3b2c3b2c4d7edac6e6fa932fbce766504c8f468492ea34b237b4a9";
const VECTOR_CLI_TOKEN = "rty_cli_Zx8Kq2Lm5Nv7Bc1Df4Gh6Jk9Pr3St0WyAeIoUuEa";
const VECTOR_CLI_TOKEN_HASH = "3075fe1c771a8de9c10e7d0fbff9cc5f34245e8d4c0eb7750d3e0a9f3bd51551";

describe("C5 keys", () => {
  it("matches the contract vectors", () => {
    expect(VECTOR_KEY).toHaveLength(40);
    expect(API_KEY_PATTERN.test(VECTOR_KEY)).toBe(true);
    expect(sha256Hex(VECTOR_KEY)).toBe(VECTOR_KEY_HASH);
    expect(displayPrefix(VECTOR_KEY)).toBe("rty_dev_Ab3x");
    expect(VECTOR_CLI_TOKEN).toHaveLength(48);
    expect(sha256Hex(VECTOR_CLI_TOKEN)).toBe(VECTOR_CLI_TOKEN_HASH);
  });

  it.each([
    ["rty_prod_" + "a".repeat(32), "prod"],
    ["rty_stg_" + "Z".repeat(32), "stg"],
    ["rty_dev_" + "0123456789".repeat(3) + "aZ", "dev"],
  ])("accepts %s", (key, short) => {
    expect(apiKeyShortForm(key)).toBe(short);
  });

  it.each([
    ["empty", ""],
    ["31 secret chars", "rty_dev_" + "a".repeat(31)],
    ["33 secret chars", "rty_dev_" + "a".repeat(33)],
    ["unknown environment", "rty_test_" + "a".repeat(32)],
    ["CLI token", VECTOR_CLI_TOKEN],
    ["upper-case prefix", "RTY_DEV_" + "a".repeat(32)],
    ["no rty prefix", "sk-" + "a".repeat(40)],
    ["non-base62 char", "rty_dev_" + "a".repeat(31) + "-"],
    ["non-ASCII letter", "rty_dev_" + "a".repeat(31) + "é"],
    ["trailing newline", VECTOR_KEY + "\n"],
    ["leading space", " " + VECTOR_KEY],
    ["self-hosted static key", "routy-integration-test-key-000"],
  ])("rejects %s", (_name, key) => {
    expect(apiKeyShortForm(key)).toBeNull();
  });

  it("generates well-formed keys for each environment", () => {
    for (const [env, short] of [["production", "prod"], ["staging", "stg"], ["development", "dev"]] as const) {
      const key = generateApiKey(env);
      expect(apiKeyShortForm(key)).toBe(short);
      expect(displayPrefix(key)).toBe(key.slice(0, `rty_${short}_`.length + 4));
    }
    expect(randomBase62(500)).toMatch(/^[0-9A-Za-z]{500}$/);
  });
});

describe("C8 effective daily limit", () => {
  it("is the project override, else the plan default", () => {
    expect(effectiveDailyRequestLimit("free", null)).toBe(5_000);
    expect(effectiveDailyRequestLimit("pro", null)).toBeNull();
    expect(effectiveDailyRequestLimit("enterprise", null)).toBeNull();
    expect(effectiveDailyRequestLimit("free", 3)).toBe(3);
    expect(effectiveDailyRequestLimit("pro", 100)).toBe(100);
  });
});

describe("TtlLruCache", () => {
  it("expires entries per their own TTL and evicts the least recently used", () => {
    let now = 0;
    const c = new TtlLruCache<string, number>(2, () => now);
    c.set("a", 1, 100);
    c.set("b", 2, 10);
    now = 20;
    expect(c.get("b")).toBeUndefined();
    expect(c.getStale("b")).toBe(2); // expired, kept as a fallback
    c.set("b", 2, 100);
    expect(c.get("a")).toBe(1); // a is now the most recent
    c.set("c", 3, 100); // evicts b
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe(1);
    now = 500;
    expect(c.getStale("c")).toBe(3);
    expect(c.get("c")).toBeUndefined();
  });

  it("deletes by predicate", () => {
    const c = new TtlLruCache<string, { p: string }>(10);
    c.set("1", { p: "x" }, 1000);
    c.set("2", { p: "y" }, 1000);
    c.set("3", { p: "x" }, 1000);
    expect(c.deleteWhere((v) => v.p === "x")).toBe(2);
    expect(c.size).toBe(1);
  });
});

const ROW: KeyRow = {
  key_id: "aaaaaaaa-0000-4000-8000-000000000001",
  project_id: "bbbbbbbb-0000-4000-8000-000000000001",
  environment_id: "cccccccc-0000-4000-8000-000000000001",
  environment: "development",
  mode: "shadow",
  strategy: "balanced",
  daily_spend_cap_usd: "12.50",
  org_id: "dddddddd-0000-4000-8000-000000000001",
  project_slug: "demo",
  daily_request_limit: null,
  effective_plan: "free",
};

class StubLookup implements KeyLookup {
  rows = new Map<string, KeyRow>([[VECTOR_KEY_HASH, ROW]]);
  calls: string[] = [];
  failWith: Error | null = null;
  gate: Promise<void> | null = null;
  async findByHash(keyHash: string): Promise<KeyRow | null> {
    this.calls.push(keyHash);
    if (this.gate) await this.gate;
    if (this.failWith) throw this.failWith;
    return this.rows.get(keyHash) ?? null;
  }
}

function setup() {
  let now = 1_000;
  const lookup = new StubLookup();
  const lines: Record<string, unknown>[] = [];
  const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(JSON.parse(s)) });
  const auth = new CloudKeyAuthenticator({
    lookup,
    logger,
    appUrl: "https://app.example.test",
    cacheMax: 100,
    positiveTtlMs: 60_000,
    negativeTtlMs: 10_000,
    now: () => now,
  });
  return { auth, lookup, lines, advance: (ms: number) => (now += ms) };
}

describe("CloudKeyAuthenticator", () => {
  it("builds the cloud principal from the C4.3 row", async () => {
    const { auth } = setup();
    expect(await auth.authenticate(VECTOR_KEY)).toEqual({
      kind: "cloud",
      keyId: ROW.key_id,
      orgId: ROW.org_id,
      projectId: ROW.project_id,
      projectSlug: "demo",
      environmentId: ROW.environment_id,
      environment: "development",
      effectivePlan: "free",
      mode: "shadow",
      strategy: "balanced",
      dailySpendCapUsd: 12.5,
      dailyRequestLimit: 5_000,
    });
  });

  it("refuses malformed keys without a lookup", async () => {
    const { auth, lookup } = setup();
    for (const k of ["", "nope", VECTOR_KEY.slice(0, -1), VECTOR_CLI_TOKEN]) expect(await auth.authenticate(k)).toBeNull();
    expect(lookup.calls).toEqual([]);
  });

  it("caches valid keys for the positive TTL and unknown keys for the negative TTL", async () => {
    const { auth, lookup, advance } = setup();
    const unknown = "rty_dev_" + "x".repeat(32);
    await auth.authenticate(VECTOR_KEY);
    await auth.authenticate(unknown);
    await auth.authenticate(VECTOR_KEY);
    await auth.authenticate(unknown);
    expect(lookup.calls).toHaveLength(2);
    advance(10_000); // negative entry expired, positive still live
    await auth.authenticate(VECTOR_KEY);
    await auth.authenticate(unknown);
    expect(lookup.calls).toHaveLength(3);
    advance(50_000);
    await auth.authenticate(VECTOR_KEY);
    expect(lookup.calls).toHaveLength(4);
    expect(lookup.calls.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
  });

  it("coalesces concurrent misses for one key into one lookup", async () => {
    const { auth, lookup } = setup();
    let open!: () => void;
    lookup.gate = new Promise((r) => (open = r));
    const all = Promise.all(Array.from({ length: 20 }, () => auth.authenticate(VECTOR_KEY)));
    open();
    const results = await all;
    expect(lookup.calls).toHaveLength(1);
    expect(results.every((p) => p?.keyId === ROW.key_id)).toBe(true);
  });

  it("rejects a key whose prefix doesn't match its row's environment, and logs the key id", async () => {
    const { auth, lookup, lines } = setup();
    const prodKey = "rty_prod_" + "Q".repeat(32);
    lookup.rows.set(sha256Hex(prodKey), ROW); // row says development
    expect(await auth.authenticate(prodKey)).toBeNull();
    const line = lines.find((l) => l.msg === "cloud auth: key prefix does not match its environment");
    expect(line).toMatchObject({ level: 50, key_id: ROW.key_id });
    expect(JSON.stringify(lines)).not.toContain(prodKey);
  });

  it("uses the plan default limit only when the project has no override", async () => {
    const { auth, lookup } = setup();
    lookup.rows.set(VECTOR_KEY_HASH, { ...ROW, effective_plan: "pro", daily_request_limit: 3, daily_spend_cap_usd: null });
    expect(await auth.authenticate(VECTOR_KEY)).toMatchObject({ effectivePlan: "pro", dailyRequestLimit: 3, dailySpendCapUsd: null });
  });

  it("answers 503 service_unavailable with Retry-After 5 when the database is down and the key isn't cached", async () => {
    const { auth, lookup, lines } = setup();
    lookup.failWith = new Error("connect ECONNREFUSED 127.0.0.1:5432");
    const err = await auth.authenticate(VECTOR_KEY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetryAfterError);
    expect(err).toMatchObject({
      status: 503,
      type: "service_unavailable_error",
      code: "service_unavailable",
      message: "Routy can't verify keys right now; retry shortly.",
      retryAfterSeconds: 5,
    });
    expect(JSON.stringify(lines)).not.toContain(VECTOR_KEY_HASH);
  });

  it("keeps a cached key working while the database is down, even past its TTL", async () => {
    const { auth, lookup, advance } = setup();
    await auth.authenticate(VECTOR_KEY);
    lookup.failWith = new Error("timeout");
    expect(await auth.authenticate(VECTOR_KEY)).toMatchObject({ keyId: ROW.key_id });
    advance(120_000);
    expect(await auth.authenticate(VECTOR_KEY)).toMatchObject({ keyId: ROW.key_id });
    lookup.failWith = null;
    lookup.rows.clear(); // revoked meanwhile: the next successful lookup wins
    advance(120_000);
    expect(await auth.authenticate(VECTOR_KEY)).toBeNull();
  });

  it("invalidates cached entries", async () => {
    const { auth, lookup } = setup();
    await auth.authenticate(VECTOR_KEY);
    expect([...auth.invalidate((p) => p?.projectId === ROW.project_id)]).toEqual([ROW.project_id]);
    await auth.authenticate(VECTOR_KEY);
    expect(lookup.calls).toHaveLength(2);
    expect(auth.invalidate().size).toBe(1);
  });

  it("has the exact C11.5 401 and logs no secret for a rejected key", () => {
    const { auth } = setup();
    const err = auth.rejection();
    expect(err).toBeInstanceOf(RoutyError);
    expect(err).toMatchObject({ status: 401, type: "authentication_error", code: "invalid_api_key", message: "Invalid Routy API key. Create one at https://app.example.test/projects" });
    expect(auth.describeRejected(VECTOR_KEY)).toEqual({ keyPrefix: "rty_dev_Ab3x" });
    expect(auth.describeRejected("sk-live-secret-value")).toEqual({ malformedKey: true });
  });
});
