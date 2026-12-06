import { describe, expect, it } from "vitest";
import { extractBearerToken, StaticKeyAuthenticator } from "../../src/api/middleware/authentication.js";
import { ConfigError, loadEnv } from "../../src/config/env.js";
import {
  ProviderError,
  internalError,
  modelNotFound,
  sanitizeUpstreamText,
  toErrorEnvelope,
  toRoutyError,
} from "../../src/utils/errors.js";
import { acceptOrCreateRequestId, keyFingerprint } from "../../src/utils/ids.js";

const KEY = "routy-local-test-key-0123456789";

describe("authentication", () => {
  it("accepts the configured key and rejects others", async () => {
    const auth = new StaticKeyAuthenticator(KEY);
    expect(await auth.authenticate(KEY)).toEqual({ keyId: keyFingerprint(KEY), kind: "static" });
    expect(await auth.authenticate("wrong")).toBeNull();
    expect(await auth.authenticate(`${KEY}x`)).toBeNull();
  });

  it("parses Bearer headers strictly", () => {
    expect(extractBearerToken(`Bearer ${KEY}`)).toBe(KEY);
    expect(extractBearerToken(`bearer ${KEY}`)).toBe(KEY);
    expect(extractBearerToken(KEY)).toBeNull();
    expect(extractBearerToken("Basic abc")).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });

  it("fingerprints are short and do not contain the key", () => {
    const fp = keyFingerprint(KEY);
    expect(fp).toHaveLength(12);
    expect(KEY).not.toContain(fp);
  });
});

describe("error normalization", () => {
  it("produces the standard envelope", () => {
    expect(toErrorEnvelope(modelNotFound("x"), "req_1")).toEqual({
      error: {
        message: expect.stringContaining("'x'"),
        type: "invalid_request_error",
        code: "model_not_found",
        param: "model",
        request_id: "req_1",
      },
    });
  });

  it("hides unknown errors behind a generic internal error", () => {
    const e = toRoutyError(new Error("db password is hunter2"));
    expect(e.status).toBe(500);
    expect(e.message).not.toContain("hunter2");
    expect(internalError().code).toBe("internal_error");
  });

  it.each([
    ["auth", 502, "provider_authentication_failed"],
    ["rate_limit", 429, "provider_rate_limited"],
    ["timeout", 504, "provider_timeout"],
    ["unavailable", 503, "provider_unavailable"],
    ["bad_response", 502, "provider_bad_response"],
    ["network", 502, "provider_network_error"],
    ["invalid_request", 400, "provider_rejected_request"],
  ] as const)("provider %s -> %i %s", (kind, status, code) => {
    const e = new ProviderError({ kind, providerId: "p" });
    expect(e.status).toBe(status);
    expect(e.code).toBe(code);
  });

  it("redacts credential-looking text and bounds length", () => {
    const out = sanitizeUpstreamText("key nvapi-AAAAAAAAAAAAAAAA and sk-BBBBBBBBBBBB and Bearer CCCCCCCCCCCC " + "x".repeat(500));
    expect(out).not.toMatch(/AAAA|BBBB|CCCC/);
    expect(out.length).toBeLessThanOrEqual(301);
  });
});

describe("request ids", () => {
  it("accepts well-formed incoming ids and replaces bad ones", () => {
    expect(acceptOrCreateRequestId("trace-abc-12345")).toBe("trace-abc-12345");
    expect(acceptOrCreateRequestId("bad id with spaces")).toMatch(/^req_[a-f0-9]{32}$/);
    expect(acceptOrCreateRequestId(undefined)).toMatch(/^req_/);
  });
});

describe("configuration", () => {
  const base = { ROUTY_API_KEY: KEY, TELEMETRY_SINK: "log" };

  it("applies defaults", () => {
    const env = loadEnv(base);
    expect(env.PORT).toBe(4000);
    expect(env.REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(env.MAX_RETRIES).toBe(0);
    expect(env.LOG_REQUEST_CONTENT).toBe(false);
    expect(env.NVIDIA_NIM_BASE_URL).toBe("https://integrate.api.nvidia.com/v1");
    expect(env.NVIDIA_NIM_API_KEY).toBeUndefined();
  });

  it("does not require provider credentials", () => {
    expect(() => loadEnv(base)).not.toThrow();
  });

  it("fails readably when essentials are missing, without echoing secrets", () => {
    expect(() => loadEnv({})).toThrow(ConfigError);
    try {
      loadEnv({ ROUTY_API_KEY: "short", NVIDIA_NIM_API_KEY: "nvapi-secret-value" });
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain("ROUTY_API_KEY");
      expect(msg).toContain("DATABASE_URL");
      expect(msg).not.toContain("nvapi-secret-value");
    }
  });

  it("treats empty strings as unset and strips trailing slashes", () => {
    const env = loadEnv({ ...base, OPENAI_API_KEY: "", NVIDIA_NIM_BASE_URL: "http://localhost:8000/v1/" });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.NVIDIA_NIM_BASE_URL).toBe("http://localhost:8000/v1");
  });
});
