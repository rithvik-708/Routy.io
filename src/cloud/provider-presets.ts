/**
 * Provider presets (contract C7): the upstream for each `provider_credentials.provider`.
 * `custom` takes its base URL and max-tokens field from the row.
 */

export type ProviderPresetId = "openai" | "anthropic" | "google" | "groq" | "deepinfra" | "together" | "openrouter" | "nvidia-nim" | "custom";

export interface ProviderPreset {
  id: ProviderPresetId;
  /** `{Provider}` in the C11.5 messages. Custom credentials use their slug instead. */
  displayName: string;
  kind: "openai-compatible" | "anthropic" | "nvidia-nim";
  /** Null for custom: the row's base_url. */
  baseUrl: string | null;
  /** Null for the native Anthropic adapter (always `max_tokens`). */
  maxTokensField: "max_tokens" | "max_completion_tokens" | null;
}

export const PROVIDER_PRESETS: Readonly<Record<ProviderPresetId, ProviderPreset>> = {
  openai: { id: "openai", displayName: "OpenAI", kind: "openai-compatible", baseUrl: "https://api.openai.com/v1", maxTokensField: "max_completion_tokens" },
  anthropic: { id: "anthropic", displayName: "Anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", maxTokensField: null },
  google: { id: "google", displayName: "Google", kind: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", maxTokensField: "max_tokens" },
  groq: { id: "groq", displayName: "Groq", kind: "openai-compatible", baseUrl: "https://api.groq.com/openai/v1", maxTokensField: "max_tokens" },
  deepinfra: { id: "deepinfra", displayName: "DeepInfra", kind: "openai-compatible", baseUrl: "https://api.deepinfra.com/v1/openai", maxTokensField: "max_tokens" },
  together: { id: "together", displayName: "Together", kind: "openai-compatible", baseUrl: "https://api.together.xyz/v1", maxTokensField: "max_tokens" },
  openrouter: { id: "openrouter", displayName: "OpenRouter", kind: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", maxTokensField: "max_tokens" },
  "nvidia-nim": { id: "nvidia-nim", displayName: "NVIDIA NIM", kind: "nvidia-nim", baseUrl: "https://integrate.api.nvidia.com/v1", maxTokensField: "max_tokens" },
  custom: { id: "custom", displayName: "Custom", kind: "openai-compatible", baseUrl: null, maxTokensField: "max_tokens" },
};

export const isProviderPresetId = (v: string): v is ProviderPresetId => Object.hasOwn(PROVIDER_PRESETS, v);

/** `{Provider}` for a credential: the preset's name, or the slug for custom. */
export const providerDisplayName = (provider: ProviderPresetId, slug: string): string => (provider === "custom" ? slug : PROVIDER_PRESETS[provider].displayName);
