import type { Env } from "../../config/env.js";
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

/**
 * Register a provider only when its credentials are configured. Missing credentials
 * are not an error: models served by that provider are simply not exposed.
 */
export function createProviderRegistryFromEnv(env: Env): ProviderRegistry {
  const registry = new ProviderRegistry();
  if (env.NVIDIA_NIM_API_KEY) {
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
  if (env.OPENAI_API_KEY) {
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
  return registry;
}
