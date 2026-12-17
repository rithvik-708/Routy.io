import { describe, expect, it } from "vitest";
import type { CloudPrincipal } from "../../src/api/middleware/authentication.js";
import { CredentialDecryptError, decryptCredential, encryptCredential, type StoredCredential } from "../../src/cloud/credential-crypto.js";
import { PROVIDER_PRESETS, providerDisplayName } from "../../src/cloud/provider-presets.js";
import { inScope, resolveTenantModel, type CredentialRow, type TenantContext } from "../../src/cloud/tenant-runtime.js";
import { RoutyError } from "../../src/utils/errors.js";

// Contract C6 test vector: the dashboard's tests use the same values.
const MASTER = Buffer.from("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "base64");
const VECTOR = {
  iv: "a0a1a2a3a4a5a6a7a8a9aaab",
  credentialId: "11111111-2222-4333-8444-555555555555",
  projectId: "66666666-7777-4888-9999-aaaaaaaaaaaa",
  plaintext: "sk-test-routy-vector-0001",
  ciphertext: "9573515920b87692100af2a77e57b6bb13d83662bf87725cad",
  tag: "5c41244d68e1eb55d0319ed1b1ca3b78",
};
const ring = { get: (v: number) => (v === 1 ? MASTER : undefined) };
const stored = (over: Partial<StoredCredential> = {}): StoredCredential => ({
  id: VECTOR.credentialId,
  projectId: VECTOR.projectId,
  ciphertext: Buffer.from(VECTOR.ciphertext, "hex"),
  iv: Buffer.from(VECTOR.iv, "hex"),
  authTag: Buffer.from(VECTOR.tag, "hex"),
  keyVersion: 1,
  ...over,
});
const flip = (hex: string, byte = 0) => {
  const b = Buffer.from(hex, "hex");
  b[byte]! ^= 0x01;
  return b;
};

describe("C6 credential encryption", () => {
  it("matches the contract vector", () => {
    expect(MASTER).toHaveLength(32);
    expect(MASTER[0]).toBe(0x00);
    expect(MASTER[31]).toBe(0x1f);
    const enc = encryptCredential({ plaintext: VECTOR.plaintext, credentialId: VECTOR.credentialId, projectId: VECTOR.projectId, keyVersion: 1, key: MASTER, iv: Buffer.from(VECTOR.iv, "hex") });
    expect(enc.ciphertext.toString("hex")).toBe(VECTOR.ciphertext);
    expect(enc.authTag.toString("hex")).toBe(VECTOR.tag);
    expect(enc.last4).toBe("0001");
    expect(decryptCredential(stored(), ring)).toBe(VECTOR.plaintext);
  });

  it("trims the plaintext and uses a new IV each time", () => {
    const a = encryptCredential({ plaintext: "  sk-abc  \n", credentialId: VECTOR.credentialId, projectId: VECTOR.projectId, keyVersion: 1, key: MASTER });
    const b = encryptCredential({ plaintext: "sk-abc", credentialId: VECTOR.credentialId, projectId: VECTOR.projectId, keyVersion: 1, key: MASTER });
    expect(a.iv.equals(b.iv)).toBe(false);
    expect(decryptCredential({ id: VECTOR.credentialId, projectId: VECTOR.projectId, ...a }, ring)).toBe("sk-abc");
  });

  it.each([
    ["another credential id (AAD)", { id: "11111111-2222-4333-8444-555555555556" }],
    ["another project id (row copied to another project)", { projectId: "66666666-7777-4888-9999-aaaaaaaaaaab" }],
    ["a flipped tag byte", { authTag: flip(VECTOR.tag, 7) }],
    ["a flipped ciphertext byte", { ciphertext: flip(VECTOR.ciphertext, 3) }],
    ["a different IV", { iv: flip(VECTOR.iv, 0) }],
  ] as const)("fails with %s", (_n, over) => {
    expect(() => decryptCredential(stored(over), ring)).toThrow(CredentialDecryptError);
  });

  it("fails without the row's key version, and never says anything secret", () => {
    const err = (() => {
      try {
        decryptCredential(stored({ keyVersion: 2 }), ring);
      } catch (e) {
        return e as CredentialDecryptError;
      }
    })();
    expect(err?.reason).toBe("unknown_key_version");
    expect(JSON.stringify({ m: err?.message, s: err?.stack })).not.toContain(VECTOR.plaintext);
  });
});

describe("C7 presets", () => {
  it("match the contract table", () => {
    const table = Object.values(PROVIDER_PRESETS).map((p) => [p.id, p.kind, p.baseUrl, p.maxTokensField]);
    expect(table).toEqual([
      ["openai", "openai-compatible", "https://api.openai.com/v1", "max_completion_tokens"],
      ["anthropic", "anthropic", "https://api.anthropic.com/v1", null],
      ["google", "openai-compatible", "https://generativelanguage.googleapis.com/v1beta/openai", "max_tokens"],
      ["groq", "openai-compatible", "https://api.groq.com/openai/v1", "max_tokens"],
      ["deepinfra", "openai-compatible", "https://api.deepinfra.com/v1/openai", "max_tokens"],
      ["together", "openai-compatible", "https://api.together.xyz/v1", "max_tokens"],
      ["openrouter", "openai-compatible", "https://openrouter.ai/api/v1", "max_tokens"],
      ["nvidia-nim", "nvidia-nim", "https://integrate.api.nvidia.com/v1", "max_tokens"],
      ["custom", "openai-compatible", null, "max_tokens"],
    ]);
  });

  it("names providers as C11.5 does", () => {
    expect(Object.values(PROVIDER_PRESETS).filter((p) => p.id !== "custom").map((p) => p.displayName)).toEqual([
      "OpenAI",
      "Anthropic",
      "Google",
      "Groq",
      "DeepInfra",
      "Together",
      "OpenRouter",
      "NVIDIA NIM",
    ]);
    expect(providerDisplayName("custom", "fake")).toBe("fake");
  });
});

const row = (over: Partial<CredentialRow>): CredentialRow => ({
  id: "c0000000-0000-4000-8000-000000000000",
  project_id: VECTOR.projectId,
  environment_id: null,
  provider: "openai",
  slug: "openai",
  base_url: null,
  max_tokens_field: null,
  ciphertext: Buffer.alloc(1),
  iv: Buffer.alloc(12),
  auth_tag: Buffer.alloc(16),
  key_version: 1,
  last4: "abcd",
  updated_at: new Date(0),
  ...over,
});

describe("credentials in scope (C4.3)", () => {
  it("prefers the environment-specific row when two share a slug, whatever the order", () => {
    const projectWide = row({ id: "c1", environment_id: null });
    const envSpecific = row({ id: "c2", environment_id: "e1" });
    const other = row({ id: "c3", provider: "custom", slug: "fake", base_url: "https://x.example/v1" });
    expect(inScope([projectWide, envSpecific, other]).map((c) => c.id)).toEqual(["c2", "c3"]);
    expect(inScope([envSpecific, projectWide]).map((c) => c.id)).toEqual(["c2"]);
    expect(inScope([other])[0]).toMatchObject({ displayName: "fake", provider: "custom" });
  });

  it("skips rows with an unknown provider", () => {
    expect(inScope([row({ provider: "acme", slug: "acme" })])).toEqual([]);
  });
});

describe("tenant model resolution (C11.6 rules 2 and 5)", () => {
  const principal = { projectSlug: "demo" } as CloudPrincipal;
  const ctx = (rows: CredentialRow[]): TenantContext => ({
    principal,
    credentials: inScope(rows),
    appUrl: "https://app.example.test",
    provider: () => {
      throw new Error("unused");
    },
    isHealthy: () => true,
  });
  const openai = row({ id: "c-openai" });
  const fake = row({ id: "c-fake", provider: "custom", slug: "fake", base_url: "https://x.example/v1" });

  it("routes {slug}/{model} to that credential with the rest as the upstream model", () => {
    expect(resolveTenantModel("fake/meta/llama-3", ctx([openai, fake]))).toMatchObject({ credential: { id: "c-fake" }, upstreamModel: "meta/llama-3" });
  });

  it("forwards any model unchanged when the scope has exactly one credential", () => {
    expect(resolveTenantModel("gpt-4o", ctx([openai]))).toMatchObject({ credential: { id: "c-openai" }, upstreamModel: "gpt-4o" });
    expect(resolveTenantModel("nobody/knows", ctx([openai]))).toMatchObject({ upstreamModel: "nobody/knows" });
  });

  it("answers model_not_found with the exact C11.5 message otherwise", () => {
    const err = (() => {
      try {
        resolveTenantModel("mystery-1", ctx([openai, fake]));
      } catch (e) {
        return e as RoutyError;
      }
    })();
    expect(err).toMatchObject({
      status: 400,
      type: "invalid_request_error",
      code: "model_not_found",
      message: 'Routy can\'t tell which provider serves "mystery-1". Use "<provider>/mystery-1" (for example "deepinfra/mystery-1"), or add the provider at https://app.example.test/p/demo/providers',
    });
    expect(() => resolveTenantModel("anything", ctx([]))).toThrow(RoutyError);
  });

  it("does not forward auto upstream", () => {
    expect(() => resolveTenantModel("auto", ctx([openai]))).toThrow(/not available in Routy Cloud yet/);
    expect(() => resolveTenantModel("routy/auto", ctx([openai]))).toThrow(/not available in Routy Cloud yet/);
  });
});
