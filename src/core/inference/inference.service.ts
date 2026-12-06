import type { Logger } from "../../observability/logger.js";
import { ProviderError, capabilityNotSupported, internalError } from "../../utils/errors.js";
import type { ModelRegistry } from "../models/model-registry.js";
import type { ModelConfig } from "../models/model.types.js";
import type { ProviderHealthTracker } from "../providers/health-tracker.js";
import type { ProviderRegistry } from "../providers/provider-registry.js";
import type { LLMProvider } from "../providers/provider.interface.js";
import type { InferenceTracker } from "./inference.tracker.js";
import type {
  ChatMessage,
  ModelParameters,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedStreamEvent,
  ToolChoice,
  ToolDefinition,
} from "./inference.types.js";

/** Protocol-independent inference request produced by an API adapter. */
export interface InferenceRequest {
  /** Public Routy model id or alias. */
  model: string;
  messages: ChatMessage[];
  params: ModelParameters;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  user?: string;
  stream: boolean;
}

export interface PreparedInference {
  model: ModelConfig;
  provider: LLMProvider;
  normalized: NormalizedRequest;
}

export interface InferenceServiceDeps {
  models: ModelRegistry;
  providers: ProviderRegistry;
  health: ProviderHealthTracker;
  logger: Logger;
  maxRetries: number;
  retryBaseDelayMs: number;
}

const MAX_RETRY_DELAY_MS = 10_000;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function hasImages(messages: ChatMessage[]): boolean {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
}

/**
 * Orchestration layer: resolves models and providers, enforces capabilities,
 * executes the call (with conservative retries for non-streaming requests) and
 * feeds the tracker. Knows nothing about HTTP.
 */
export class InferenceService {
  constructor(private readonly deps: InferenceServiceDeps) {}

  /** Resolve the model and provider and validate capabilities. Throws RoutyError. */
  prepare(req: InferenceRequest, tracker: InferenceTracker): PreparedInference {
    tracker.requestedModel = req.model;
    tracker.streaming = req.stream;
    const { config: model } = this.deps.models.resolve(req.model);
    tracker.model = model;

    const caps = model.capabilities;
    if (req.stream && !caps.streaming) throw capabilityNotSupported(model.id, "streaming", "stream");
    if ((req.tools?.length ?? 0) > 0 && !caps.toolCalling) throw capabilityNotSupported(model.id, "tool calling", "tools");
    const rf = req.params.responseFormat?.type;
    if ((rf === "json_object" || rf === "json_schema") && !caps.jsonMode) {
      throw capabilityNotSupported(model.id, "JSON response formats", "response_format");
    }
    if (!caps.vision && hasImages(req.messages)) throw capabilityNotSupported(model.id, "image inputs", "messages");

    const provider = this.deps.providers.get(model.providerId);
    // The registry already checks provider availability; this guards against drift.
    if (!provider) throw internalError(new Error(`provider '${model.providerId}' missing for model '${model.id}'`));

    const normalized: NormalizedRequest = {
      providerModelId: model.providerModelId,
      messages: req.messages,
      params: req.params,
      ...(req.tools ? { tools: req.tools } : {}),
      ...(req.toolChoice !== undefined ? { toolChoice: req.toolChoice } : {}),
      ...(req.user !== undefined ? { user: req.user } : {}),
    };
    return { model, provider, normalized };
  }

  /** Non-streaming generation with bounded retries on transient provider errors. */
  async complete(p: PreparedInference, tracker: InferenceTracker, signal: AbortSignal): Promise<NormalizedResponse> {
    const { provider } = p;
    for (let attempt = 0; ; attempt++) {
      tracker.markUpstreamStart();
      try {
        const res = await provider.generate(p.normalized, { signal, requestId: tracker.requestId });
        tracker.markUpstreamEnd();
        this.deps.health.recordSuccess(provider.id);
        tracker.upstreamStatus = res.upstreamStatus;
        tracker.usage = res.usage;
        const first = res.choices[0];
        tracker.finishReason = first?.finishReason ?? null;
        tracker.toolCallCount = first?.message.toolCalls?.length ?? 0;
        return res;
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        this.deps.health.recordFailure(provider.id, err.kind);
        if (err.upstreamStatus !== null) tracker.upstreamStatus = err.upstreamStatus;
        const canRetry = err.retryable && attempt < this.deps.maxRetries && !signal.aborted;
        if (!canRetry) throw err;
        const backoff = this.deps.retryBaseDelayMs * 2 ** attempt;
        const delay = Math.min(MAX_RETRY_DELAY_MS, Math.max(backoff, (err.retryAfterSeconds ?? 0) * 1000));
        tracker.retries += 1;
        this.deps.logger.warn(
          { requestId: tracker.requestId, providerId: provider.id, errorCode: err.code, attempt: attempt + 1, delayMs: delay },
          "retrying provider call",
        );
        try {
          await abortableSleep(delay, signal);
        } catch {
          throw new ProviderError({ kind: "cancelled", providerId: provider.id });
        }
      }
    }
  }

  /**
   * Streaming generation. Never retried: once any output may have been produced a
   * retry could duplicate side effects in the client.
   */
  async *stream(
    p: PreparedInference,
    tracker: InferenceTracker,
    signal: AbortSignal,
  ): AsyncGenerator<NormalizedStreamEvent> {
    const { provider } = p;
    const toolCallIndexes = new Set<number>();
    tracker.markUpstreamStart();
    try {
      for await (const ev of provider.stream(p.normalized, { signal, requestId: tracker.requestId })) {
        switch (ev.type) {
          case "start":
            tracker.upstreamStatus = ev.upstreamStatus;
            break;
          case "content_delta":
          case "reasoning_delta":
            tracker.markFirstToken();
            break;
          case "tool_call_delta":
            tracker.markFirstToken();
            if (ev.choiceIndex === 0) toolCallIndexes.add(ev.index);
            break;
          case "finish":
            if (ev.choiceIndex === 0) tracker.finishReason = ev.finishReason;
            break;
          case "usage":
            tracker.usage = ev.usage;
            break;
        }
        yield ev;
      }
      tracker.markUpstreamEnd();
      tracker.toolCallCount = toolCallIndexes.size;
      this.deps.health.recordSuccess(provider.id);
    } catch (err) {
      tracker.toolCallCount = toolCallIndexes.size;
      if (err instanceof ProviderError) this.deps.health.recordFailure(provider.id, err.kind);
      throw err;
    }
  }
}
