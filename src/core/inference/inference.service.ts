import type { Logger } from "../../observability/logger.js";
import { ProviderError, RoutyError, capabilityNotSupported, internalError, invalidRoutingControl } from "../../utils/errors.js";
import { missingCapabilities, requiredCapabilities } from "../models/capabilities.js";
import type { ModelRegistry } from "../models/model-registry.js";
import type { ModelConfig } from "../models/model.types.js";
import type { ProviderHealthTracker } from "../providers/health-tracker.js";
import type { ProviderRegistry } from "../providers/provider-registry.js";
import type { LLMProvider, ProviderCallOptions } from "../providers/provider.interface.js";
import type { InferenceTracker } from "./inference.tracker.js";
import type {
  AnthropicNativeContent,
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
  /** Inbound Anthropic blocks, for an Anthropic upstream (#136). */
  anthropicNative?: AnthropicNativeContent;
}

export interface PreparedInference {
  model: ModelConfig;
  provider: LLMProvider;
  normalized: NormalizedRequest;
  /** Key for provider health (Routy Cloud: the tenant's credential id). Default: provider.id. */
  healthKey?: string;
  /** Key for model health (Routy Cloud: credential id and model). Default: model.id. */
  modelHealthKey?: string;
}

/** An explicit provider for a model (Routy Cloud: the tenant's credential), bypassing the registries. */
export interface InferenceTarget {
  provider: LLMProvider;
  healthKey: string;
  modelHealthKey: string;
}

export interface InferenceServiceDeps {
  models: ModelRegistry;
  providers: ProviderRegistry;
  health: ProviderHealthTracker;
  /**
   * Optional per-model health (same semantics as provider health, keyed by public
   * model id). Used by routing so one failing model does not take down every model
   * of a shared provider.
   */
  modelHealth?: ProviderHealthTracker;
  logger: Logger;
  maxRetries: number;
  retryBaseDelayMs: number;
}

const MAX_RETRY_DELAY_MS = 10_000;

/** Provider call options, with the model's own timeouts when it configures any. */
function callOptions(p: PreparedInference, tracker: InferenceTracker, signal: AbortSignal): ProviderCallOptions {
  return { signal, requestId: tracker.requestId, ...(p.model.timeouts ? { timeouts: p.model.timeouts } : {}) };
}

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
    const { config: model } = this.deps.models.resolve(req.model);
    return this.prepareForModel(model, req, tracker);
  }

  /**
   * Prepare a call to an already-selected model (used by routing). Never touches
   * tracker.requestedModel, so telemetry keeps what the client asked for (e.g. "auto").
   */
  prepareForModel(model: ModelConfig, req: InferenceRequest, tracker: InferenceTracker, target?: InferenceTarget): PreparedInference {
    tracker.streaming = req.stream;
    tracker.model = model;

    const missing = missingCapabilities(model, requiredCapabilities(req));
    switch (missing[0]) {
      case "streaming":
        throw capabilityNotSupported(model.id, "streaming", "stream");
      case "tool_calling":
        throw capabilityNotSupported(model.id, "tool calling", "tools");
      case "json_mode":
        throw capabilityNotSupported(model.id, "JSON response formats", "response_format");
      case "vision":
        throw capabilityNotSupported(model.id, "image inputs", "messages");
      case "documents":
        throw capabilityNotSupported(model.id, "document inputs", "messages");
    }

    const provider = target ? target.provider : this.deps.providers.get(model.providerId);
    // The registry already checks provider availability; this guards against drift.
    if (!provider) throw internalError(new Error(`provider '${model.providerId}' missing for model '${model.id}'`));
    // Only the native Anthropic provider can send documents; any other would drop them.
    if (req.anthropicNative?.hasDocuments && provider.kind !== "anthropic") throw capabilityNotSupported(model.id, "document inputs", "messages");

    const normalized: NormalizedRequest = {
      providerModelId: model.providerModelId,
      messages: req.messages,
      params: req.params,
      ...(req.tools ? { tools: req.tools } : {}),
      ...(req.toolChoice !== undefined ? { toolChoice: req.toolChoice } : {}),
      ...(req.user !== undefined ? { user: req.user } : {}),
      ...(req.anthropicNative ? { anthropicNative: req.anthropicNative } : {}),
    };
    return { model, provider, normalized, ...(target ? { healthKey: target.healthKey, modelHealthKey: target.modelHealthKey } : {}) };
  }

  /**
   * Resolve a client's opt-in fallback models for an explicit model (routing.fallback_models)
   * and check, before anything runs, that each one can serve this request. Rejects with
   * 400 invalid_routing_control naming the offending entry; never drops one silently.
   * `excluded` holds the administrator's excluded models and providers
   * (policy.hardLimits): a client cannot route around them through its fallback list.
   */
  resolveFallbackModels(
    ids: string[],
    primary: ModelConfig,
    req: InferenceRequest,
    excluded: { modelIds: readonly string[]; providerIds: readonly string[] } = { modelIds: [], providerIds: [] },
  ): ModelConfig[] {
    const param = "routing.fallback_models";
    const seen = new Set([primary.id]);
    const reqs = requiredCapabilities(req);
    return ids.map((id, i) => {
      let model: ModelConfig;
      try {
        model = this.deps.models.resolve(id).config;
      } catch (err) {
        const reason = err instanceof RoutyError ? err.message : "it cannot be resolved";
        throw invalidRoutingControl(`routing.fallback_models[${i}] '${id}' cannot be used: ${reason}`, param);
      }
      if (seen.has(model.id)) {
        throw invalidRoutingControl(`routing.fallback_models[${i}] '${id}' repeats '${model.id}', which is already the requested model or an earlier fallback.`, param);
      }
      seen.add(model.id);
      if (excluded.modelIds.includes(model.id) || excluded.providerIds.includes(model.providerId)) {
        throw invalidRoutingControl(`routing.fallback_models[${i}] '${id}' cannot be used: the gateway excludes it.`, param);
      }
      const missing = missingCapabilities(model, reqs);
      if (missing.length > 0) {
        throw invalidRoutingControl(`routing.fallback_models[${i}] '${id}' cannot serve this request: missing ${missing.join(", ")}.`, param);
      }
      return model;
    });
  }

  private recordSuccess(p: PreparedInference) {
    this.deps.health.recordSuccess(p.healthKey ?? p.provider.id);
    this.deps.modelHealth?.recordSuccess(p.modelHealthKey ?? p.model.id);
  }

  private recordFailure(p: PreparedInference, err: ProviderError) {
    this.deps.health.recordFailure(p.healthKey ?? p.provider.id, err.kind);
    this.deps.modelHealth?.recordFailure(p.modelHealthKey ?? p.model.id, err.kind);
  }

  /** Non-streaming generation with bounded retries on transient provider errors. */
  async complete(p: PreparedInference, tracker: InferenceTracker, signal: AbortSignal): Promise<NormalizedResponse> {
    const { provider } = p;
    for (let attempt = 0; ; attempt++) {
      tracker.markUpstreamStart();
      try {
        const res = await provider.generate(p.normalized, callOptions(p, tracker, signal));
        tracker.markUpstreamEnd();
        this.recordSuccess(p);
        tracker.upstreamStatus = res.upstreamStatus;
        tracker.usage = res.usage;
        const first = res.choices[0];
        tracker.finishReason = first?.finishReason ?? null;
        tracker.toolCallCount = first?.message.toolCalls?.length ?? 0;
        tracker.setContent(first?.message.content);
        return res;
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        this.recordFailure(p, err);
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
    // Set after the first data event: from then on, each wait for the next event is an idle gap.
    let waitingSince: number | null = null;
    try {
      for await (const ev of provider.stream(p.normalized, callOptions(p, tracker, signal))) {
        if (waitingSince !== null) tracker.noteUpstreamGap(performance.now() - waitingSince);
        switch (ev.type) {
          case "start":
            tracker.upstreamStatus = ev.upstreamStatus;
            break;
          case "content_delta":
            tracker.markFirstToken();
            if (ev.choiceIndex === 0) tracker.noteContent(ev.text);
            break;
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
        // Measured from when the consumer asks for more: time spent on a slow client is not a gap.
        if (ev.type !== "start") waitingSince = performance.now();
      }
      tracker.markUpstreamEnd();
      tracker.toolCallCount = toolCallIndexes.size;
      this.recordSuccess(p);
    } catch (err) {
      tracker.toolCallCount = toolCallIndexes.size;
      if (err instanceof ProviderError) this.recordFailure(p, err);
      throw err;
    }
  }
}
