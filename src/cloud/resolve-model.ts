import type { Catalogue, CatalogueEntry } from "./catalogue.js";
import type { ProviderPresetId } from "./provider-presets.js";

/** What resolveModel needs to know about a credential in scope (see TenantCredential). */
export interface ScopeCredential {
  id: string;
  provider: ProviderPresetId;
  slug: string;
  /** Null = project-wide; set = this environment only. */
  environmentId: string | null;
}

export type Resolution<C extends ScopeCredential> =
  | { kind: "routing" }
  | { kind: "model"; credential: C; upstreamModel: string; catalogueEntry: CatalogueEntry | null; priced: boolean }
  | { kind: "error"; code: "provider_not_configured"; provider: ProviderPresetId }
  | { kind: "error"; code: "model_not_found" };

export const AUTO_MODEL_IDS: readonly string[] = ["auto", "routy/auto"];

/** C11.6 rule 4: well-known model-name prefixes. */
const PREFIX_RULES: readonly [RegExp, ProviderPresetId][] = [
  [/^(gpt-|o[0-9]|chatgpt-|text-embedding-|omni-)/, "openai"],
  [/^claude-/, "anthropic"],
  [/^(gemini-|gemma-)/, "google"],
];

/**
 * Which credential serves a requested model (contract C11.6). The first matching rule decides:
 *  1. "auto" / "routy/auto" → automatic routing;
 *  2. `{slug}/{model}` with a credential of that slug in scope → it, upstream model = the rest;
 *  3. a catalogue id or alias (case-sensitive) → that provider's credential, else provider_not_configured;
 *  4. a well-known prefix (gpt-, claude-, gemini-, …) → that provider's credential with the name unchanged,
 *     else provider_not_configured;
 *  5. exactly one credential in scope → the name, unchanged, to it;
 *  6. model_not_found.
 * A model is never refused just because Routy's catalogue doesn't list it. `credentials` is the
 * scope as C4.3 builds it (one per slug, the environment-specific row already preferred); when a
 * provider still has two (custom slugs of the same provider can't: presets have slug = provider),
 * the environment-specific one wins.
 */
export function resolveModel<C extends ScopeCredential>(requested: string, credentials: readonly C[], catalogue: Catalogue): Resolution<C> {
  if (AUTO_MODEL_IDS.includes(requested)) return { kind: "routing" };

  const byProvider = (provider: ProviderPresetId): C | undefined => {
    const matches = credentials.filter((c) => c.provider === provider);
    return matches.find((c) => c.environmentId !== null) ?? matches[0];
  };
  const priced = (provider: string, upstreamModel: string, entry: CatalogueEntry | null) =>
    entry ? catalogue.pricingOf(entry) !== null : catalogue.priceFor(provider, upstreamModel) !== null;

  const slash = /^([a-z0-9-]+)\/(.+)$/.exec(requested);
  if (slash) {
    const credential = credentials.find((c) => c.slug === slash[1]);
    if (credential) {
      const upstreamModel = slash[2]!;
      // The catalogue still prices it when the same provider model is listed there.
      const entry = credential.provider === "custom" ? null : (catalogue.enabled().find((e) => e.provider === credential.provider && e.providerModelId === upstreamModel) ?? null);
      return { kind: "model", credential, upstreamModel, catalogueEntry: entry, priced: priced(credential.provider, upstreamModel, entry) };
    }
  }

  const entry = catalogue.find(requested);
  if (entry) {
    const credential = byProvider(entry.provider);
    if (!credential) return { kind: "error", code: "provider_not_configured", provider: entry.provider };
    return { kind: "model", credential, upstreamModel: entry.providerModelId, catalogueEntry: entry, priced: priced(entry.provider, entry.providerModelId, entry) };
  }

  for (const [pattern, provider] of PREFIX_RULES) {
    if (!pattern.test(requested)) continue;
    const credential = byProvider(provider);
    if (!credential) return { kind: "error", code: "provider_not_configured", provider };
    return { kind: "model", credential, upstreamModel: requested, catalogueEntry: null, priced: priced(provider, requested, null) };
  }

  if (credentials.length === 1) {
    const credential = credentials[0]!;
    return { kind: "model", credential, upstreamModel: requested, catalogueEntry: null, priced: priced(credential.provider, requested, null) };
  }
  return { kind: "error", code: "model_not_found" };
}
