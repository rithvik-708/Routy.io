import { describe, expect, it } from "vitest";
import { Catalogue, catalogueEntrySchema, type CatalogueEntry } from "../../src/cloud/catalogue.js";
import { resolveModel, type Resolution, type ScopeCredential } from "../../src/cloud/resolve-model.js";
import { PriceSheet, type PriceSheetEntry } from "../../src/config/price-sheet.js";

// Contract C11.6, table-driven. A small fixture catalogue; the real one is checked in cloud-catalogue.test.ts.

const price = (provider: string, model: string): PriceSheetEntry => ({
  provider,
  model,
  pricing: {
    inputPerMillionTokens: 1,
    outputPerMillionTokens: 2,
    currency: "USD",
    version: "test",
    source: "test fixture",
    sourceUrl: "https://example.test/pricing",
    verifiedAt: "2026-12-17",
  },
});
const sheet = new PriceSheet([price("openai", "gpt-4o"), price("openai", "gpt-4o-mini"), price("deepinfra", "meta-llama/Llama-3.3-70B-Instruct-Turbo"), price("anthropic", "claude-haiku-4-5")]);

const entry = (over: Partial<CatalogueEntry> & Pick<CatalogueEntry, "id" | "provider" | "providerModelId">): CatalogueEntry =>
  catalogueEntrySchema.parse({
    displayName: over.id,
    capabilities: { streaming: true, toolCalling: true, jsonMode: true, vision: false },
    contextWindow: 128_000,
    priceRef: null,
    routing: { tier: "medium", routable: false },
    verifiedAt: "2026-12-17",
    sources: ["https://example.test/models"],
    ...over,
  }) as CatalogueEntry;

const catalogue = new Catalogue(
  [
    entry({ id: "gpt-4o", provider: "openai", providerModelId: "gpt-4o", priceRef: "openai:gpt-4o", aliases: ["gpt-4o-latest"] }),
    entry({ id: "claude-haiku-4-5", provider: "anthropic", providerModelId: "claude-haiku-4-5", priceRef: "anthropic:claude-haiku-4-5", aliases: ["claude-haiku"] }),
    entry({ id: "llama-3.3-70b", provider: "deepinfra", providerModelId: "meta-llama/Llama-3.3-70B-Instruct-Turbo", priceRef: "deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo" }),
    entry({ id: "groq-only", provider: "groq", providerModelId: "some-groq-model" }),
    entry({ id: "retired", provider: "openai", providerModelId: "retired-1", enabled: false }),
  ],
  sheet,
);

const cred = (provider: ScopeCredential["provider"], over: Partial<ScopeCredential> = {}): ScopeCredential => ({
  id: `c-${over.slug ?? provider}${over.environmentId ? "-env" : ""}`,
  provider,
  slug: provider,
  environmentId: null,
  ...over,
});
const openai = cred("openai");
const anthropic = cred("anthropic");
const deepinfra = cred("deepinfra");
const fake = cred("custom", { slug: "fake" });
const ok = (credential: ScopeCredential, upstreamModel: string, priced: boolean, catalogueId: string | null = null) => ({ credential, upstreamModel, priced, catalogueId });

type Expected = ReturnType<typeof ok> | { routing: true } | { error: "provider_not_configured"; provider: string } | { error: "model_not_found" };

const simplify = (r: Resolution<ScopeCredential>): Expected =>
  r.kind === "routing"
    ? { routing: true }
    : r.kind === "error"
      ? r.code === "provider_not_configured"
        ? { error: r.code, provider: r.provider }
        : { error: r.code }
      : ok(r.credential, r.upstreamModel, r.priced, r.catalogueEntry?.id ?? null);

describe("resolveModel (contract C11.6)", () => {
  it.each<[string, string, ScopeCredential[], Expected]>([
    // Rule 1: automatic routing.
    ["1 auto", "auto", [openai], { routing: true }],
    ["1 routy/auto", "routy/auto", [openai, fake], { routing: true }],
    ["1 auto with no credentials", "auto", [], { routing: true }],
    // Rule 2: {slug}/{model} with a credential of that slug.
    ["2 custom slug", "fake/any-model", [openai, fake], ok(fake, "any-model", false)],
    ["2 model with slashes", "fake/org/model:v1", [fake, openai], ok(fake, "org/model:v1", false)],
    ["2 preset slug, priced via the sheet and catalogue", "deepinfra/meta-llama/Llama-3.3-70B-Instruct-Turbo", [deepinfra, openai], ok(deepinfra, "meta-llama/Llama-3.3-70B-Instruct-Turbo", true, "llama-3.3-70b")],
    ["2 preset slug, unknown model, unpriced", "deepinfra/brand-new", [deepinfra, openai], ok(deepinfra, "brand-new", false)],
    ["2 slug not in scope falls through to later rules", "openrouter/x", [openai, anthropic], { error: "model_not_found" }],
    // Rule 3: catalogue id or alias, case-sensitive.
    ["3 catalogue id", "gpt-4o", [openai, anthropic], ok(openai, "gpt-4o", true, "gpt-4o")],
    ["3 catalogue alias", "claude-haiku", [openai, anthropic], ok(anthropic, "claude-haiku-4-5", true, "claude-haiku-4-5")],
    ["3 id with a slash, not a slug", "llama-3.3-70b", [deepinfra, openai], ok(deepinfra, "meta-llama/Llama-3.3-70B-Instruct-Turbo", true, "llama-3.3-70b")],
    ["3 catalogue model without its provider", "claude-haiku", [openai, fake], { error: "provider_not_configured", provider: "anthropic" }],
    ["3 catalogue model without a price", "groq-only", [cred("groq"), openai], ok(cred("groq"), "some-groq-model", false, "groq-only")],
    ["3 case-sensitive: GPT-4o is not the entry", "GPT-4o", [openai, anthropic], { error: "model_not_found" }],
    ["3 disabled entry is not in the catalogue (prefix rule takes it)", "retired", [openai, anthropic], { error: "model_not_found" }],
    // Rule 4: well-known prefixes, forwarded unchanged.
    ["4 gpt- prefix, priced from the sheet", "gpt-4o-mini", [openai, anthropic], ok(openai, "gpt-4o-mini", true)],
    ["4 gpt- prefix, unknown model, unpriced", "gpt-9-turbo", [openai, anthropic], ok(openai, "gpt-9-turbo", false)],
    ["4 o-series", "o7-mini", [openai, anthropic], ok(openai, "o7-mini", false)],
    ["4 chatgpt-", "chatgpt-4o-latest", [openai, anthropic], ok(openai, "chatgpt-4o-latest", false)],
    ["4 text-embedding-", "text-embedding-3-small", [openai, anthropic], ok(openai, "text-embedding-3-small", false)],
    ["4 omni-", "omni-moderation-latest", [openai, anthropic], ok(openai, "omni-moderation-latest", false)],
    ["4 claude-", "claude-opus-9", [openai, anthropic], ok(anthropic, "claude-opus-9", false)],
    ["4 gemini-", "gemini-9-pro", [openai, cred("google")], ok(cred("google"), "gemini-9-pro", false)],
    ["4 gemma-", "gemma-5-27b", [openai, cred("google")], ok(cred("google"), "gemma-5-27b", false)],
    ["4 prefix without the provider", "gemini-9-pro", [openai, anthropic], { error: "provider_not_configured", provider: "google" }],
    ["4 prefix without the provider, even with one credential", "claude-x", [openai], { error: "provider_not_configured", provider: "anthropic" }],
    ["4 gpt-4o without a catalogue entry still forwards via prefix", "gpt-4o-2024-08-06", [openai, fake], ok(openai, "gpt-4o-2024-08-06", false)],
    // Rule 5: exactly one credential.
    ["5 one credential takes any name", "mistral-large", [fake], ok(fake, "mistral-large", false)],
    ["5 one preset credential", "llama-4-scout", [deepinfra], ok(deepinfra, "llama-4-scout", false)],
    // Rule 6.
    ["6 two credentials, no rule matches", "mistral-large", [openai, fake], { error: "model_not_found" }],
    ["6 no credentials", "mistral-large", [], { error: "model_not_found" }],
  ])("%s", (_name, model, scope, expected) => {
    expect(simplify(resolveModel(model, scope, catalogue))).toEqual(expected);
  });

  it("prefers an environment-specific credential of a provider over a project-wide one", () => {
    const wide = cred("openai");
    const env = cred("openai", { environmentId: "e1" });
    expect(simplify(resolveModel("gpt-4o", [wide, env], catalogue))).toEqual(ok(env, "gpt-4o", true, "gpt-4o"));
    expect(simplify(resolveModel("gpt-5", [env, wide], catalogue))).toEqual(ok(env, "gpt-5", false));
  });
});

describe("Catalogue", () => {
  it("refuses a routable entry without a price or tool calling", () => {
    expect(() => entry({ id: "x", provider: "openai", providerModelId: "x", routing: { tier: "small", routable: true } })).toThrow(/routable needs a price/);
    expect(() =>
      entry({ id: "y", provider: "openai", providerModelId: "y", priceRef: "openai:gpt-4o", capabilities: { streaming: true, toolCalling: false, jsonMode: true, vision: false }, routing: { tier: "small", routable: true } }),
    ).toThrow(/routable needs a price/);
  });

  it("refuses a custom provider, a dangling priceRef and a name used twice", () => {
    expect(() => entry({ id: "z", provider: "custom" as never, providerModelId: "z" })).toThrow();
    expect(() => new Catalogue([entry({ id: "a", provider: "openai", providerModelId: "a", priceRef: "openai:nope" })], sheet)).toThrow(/not in the price sheet/);
    expect(() => new Catalogue([entry({ id: "a", provider: "openai", providerModelId: "a" }), entry({ id: "b", provider: "openai", providerModelId: "b", aliases: ["a"] })], sheet)).toThrow(/used by two entries/);
  });

  it("builds the ModelConfig a credential serves, with its price", () => {
    const m = catalogue.toModelConfig(catalogue.find("gpt-4o-latest")!, "openai");
    expect(m).toMatchObject({ id: "gpt-4o", providerId: "openai", providerModelId: "gpt-4o", contextWindow: 128_000, pricing: { inputPerMillionTokens: 1 } });
    expect(catalogue.toModelConfig(catalogue.find("groq-only")!, "groq").pricing).toBeNull();
  });
});
