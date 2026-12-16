import type { Env } from "../../config/env.js";
import type { ProviderEntry } from "../../config/providers.js";
import { AnthropicProvider } from "./anthropic.provider.js";
import { NvidiaNimProvider } from "./nvidia-nim.provider.js";
import { OpenAICompatibleProvider } from "./openai-compatible.provider.js";
import type { LLMProvider } from "./provider.interface.js";

export const OPENAI_PROVIDER_ID = "openai";

export class ProviderRegistry {
  private readonly providers = new Map<string, LLMProvider>();

  register(provider: LLMProvider): this {
    if (this.providers.has(provider.id)) throw new Error(`Provider '${provider.id}' is already registered`);
    this.providers.set(provider.id, provider);
    return this;
  }

  get(id: string): LLMProvider | undefined {
    return this.providers.get(id);
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  ids(): string[] {
    return [...this.providers.keys()];
  }

  all(): LLMProvider[] {
    return [...this.providers.values()];
  }
}

export interface ProviderRegistryResult {
  registry: ProviderRegistry;
  /** Providers left out because their key env var is unset (ids and env var names only, never values). */
  skipped: { id: string; apiKeyEnv: string }[];
}

/**
 * Build the registry from PROVIDERS_CONFIG_PATH entries plus the legacy NVIDIA_NIM_* / OPENAI_*
 * variables. A file entry wins over a legacy provider with the same id, so the old .env keeps
 * working until a file replaces it. A provider is registered only when its key is set: missing
 * credentials are not an error, the provider's models are simply not exposed.
 */
export function createProviderRegistry(
  env: Env,
  entries: readonly ProviderEntry[] = [],
  environ: Record<string, string | undefined> = process.env,
): ProviderRegistryResult {
  const registry = new ProviderRegistry();
  const skipped: ProviderRegistryResult["skipped"] = [];
  const fromFile = new Set(entries.map((e) => e.id));
  if (env.NVIDIA_NIM_API_KEY && !fromFile.has("nvidia-nim")) {
    registry.register(
      new NvidiaNimProvider({
        apiKey: env.NVIDIA_NIM_API_KEY,
        baseUrl: env.NVIDIA_NIM_BASE_URL,
        timeoutMs: env.REQUEST_TIMEOUT_MS,
        rateLimitScope: env.NVIDIA_NIM_RATE_LIMIT_SCOPE,
        limits: { requestsPerMinute: env.NVIDIA_NIM_MAX_RPM, maxConcurrent: env.NVIDIA_NIM_MAX_CONCURRENT, queueTimeoutMs: env.PROVIDER_QUEUE_TIMEOUT_MS },
      }),
    );
  }
  if (env.OPENAI_API_KEY && !fromFile.has(OPENAI_PROVIDER_ID)) {
    registry.register(
      new OpenAICompatibleProvider({
        id: OPENAI_PROVIDER_ID,
        baseUrl: env.OPENAI_BASE_URL,
        apiKey: env.OPENAI_API_KEY,
        timeoutMs: env.REQUEST_TIMEOUT_MS,
        supportsStreamUsage: true,
        maxTokensField: env.OPENAI_MAX_TOKENS_FIELD,
        rateLimitScope: env.OPENAI_RATE_LIMIT_SCOPE,
        limits: { requestsPerMinute: env.OPENAI_MAX_RPM, maxConcurrent: env.OPENAI_MAX_CONCURRENT, queueTimeoutMs: env.PROVIDER_QUEUE_TIMEOUT_MS },
      }),
    );
  }
  for (const e of entries) {
    const apiKey = environ[e.apiKeyEnv]?.trim();
    if (!apiKey) {
      skipped.push({ id: e.id, apiKeyEnv: e.apiKeyEnv });
      continue;
    }
    const common = {
      id: e.id,
      baseUrl: e.baseUrl,
      apiKey,
      timeoutMs: env.REQUEST_TIMEOUT_MS,
      rateLimitScope: e.rateLimitScope ?? (e.id === "nvidia-nim" ? "model" : "key"),
      limits: {
        requestsPerMinute: e.limits?.requestsPerMinute ?? 0,
        maxConcurrent: e.limits?.maxConcurrent ?? 0,
        queueTimeoutMs: env.PROVIDER_QUEUE_TIMEOUT_MS,
      },
    } as const;
    registry.register(
      e.kind === "anthropic"
        ? new AnthropicProvider(common)
        : new OpenAICompatibleProvider({ ...common, supportsStreamUsage: e.supportsStreamUsage, maxTokensField: e.maxTokensField }),
    );
  }
  return { registry, skipped };
}

/** The legacy single-provider setup: NVIDIA_NIM_* and OPENAI_* variables only. */
export function createProviderRegistryFromEnv(env: Env): ProviderRegistry {
  return createProviderRegistry(env).registry;
}
