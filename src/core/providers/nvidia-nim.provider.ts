import { OpenAICompatibleProvider, type OpenAICompatibleConfig } from "./openai-compatible.provider.js";
import type { RateLimitScope } from "../../utils/errors.js";
import type { ProviderLimits } from "./provider-limiter.js";

export const NVIDIA_NIM_PROVIDER_ID = "nvidia-nim";

export interface NvidiaNimConfig {
  apiKey: string;
  /** e.g. https://integrate.api.nvidia.com/v1 (hosted) or a self-hosted NIM's /v1 URL. */
  baseUrl: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  limits?: ProviderLimits;
  /**
   * What a NIM 429 limits. Default "model": the hosted catalogue limits each model on its
   * own. In the 2026-12-10 field test a session moved from a model that kept answering 429
   * to another model on the same key, which then succeeded (R-43). Set "key" for a
   * deployment whose limit covers the whole key.
   */
  rateLimitScope?: RateLimitScope;
}

/**
 * NVIDIA NIM exposes an OpenAI-compatible Chat Completions API, both on the hosted
 * catalogue (integrate.api.nvidia.com) and on self-hosted NIM containers. The adapter
 * reuses the OpenAI-compatible wire mapping with NIM's settings:
 *  - output limit is sent as `max_tokens`;
 *  - streamed usage is requested with `stream_options.include_usage`;
 *  - NIM error bodies use either `{error: {...}}` or problem+json
 *    (`{status, title, detail}`); both are handled by the shared error parser;
 *  - a 429 limits one model, not the key (rateLimitScope "model", configurable).
 */
export class NvidiaNimProvider extends OpenAICompatibleProvider {
  override readonly kind = "nvidia-nim";

  constructor(cfg: NvidiaNimConfig) {
    const base: OpenAICompatibleConfig = {
      id: NVIDIA_NIM_PROVIDER_ID,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
      supportsStreamUsage: true,
      maxTokensField: "max_tokens",
      rateLimitScope: cfg.rateLimitScope ?? "model",
      ...(cfg.fetchImpl ? { fetchImpl: cfg.fetchImpl } : {}),
      ...(cfg.limits ? { limits: cfg.limits } : {}),
    };
    super(base);
  }
}
