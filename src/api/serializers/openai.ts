import type {
  FinishReason,
  MessageContent,
  NormalizedResponse,
  NormalizedStreamEvent,
  TokenUsage,
} from "../../core/inference/inference.types.js";
import type { ModelConfig } from "../../core/models/model.types.js";

/** OpenAI finish reasons; Routy-internal values are mapped onto the closest one. */
function wireFinishReason(r: FinishReason): string | null {
  switch (r) {
    case "stop":
    case "length":
    case "tool_calls":
    case "content_filter":
      return r;
    case "error":
    case "unknown":
      return "stop";
  }
}

export function wireUsage(u: TokenUsage) {
  if (u.source !== "provider") return null;
  return {
    prompt_tokens: u.inputTokens ?? 0,
    completion_tokens: u.outputTokens ?? 0,
    total_tokens: u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0),
    ...(typeof u.cachedInputTokens === "number" ? { prompt_tokens_details: { cached_tokens: u.cachedInputTokens } } : {}),
    ...(typeof u.reasoningTokens === "number"
      ? { completion_tokens_details: { reasoning_tokens: u.reasoningTokens } }
      : {}),
  };
}

function contentToString(c: MessageContent | null): string | null {
  if (c === null || typeof c === "string") return c;
  return c.map((p) => (p.type === "text" ? p.text : "")).join("");
}

export function toChatCompletion(res: NormalizedResponse, ctx: { id: string; created: number; model: string }) {
  return {
    id: ctx.id,
    object: "chat.completion" as const,
    created: ctx.created,
    model: ctx.model,
    choices: res.choices.map((c) => ({
      index: c.index,
      message: {
        role: "assistant" as const,
        content: contentToString(c.message.content),
        ...(c.message.reasoningContent ? { reasoning_content: c.message.reasoningContent } : {}),
        ...(c.message.toolCalls?.length
          ? {
              tool_calls: c.message.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.function.name, arguments: tc.function.arguments },
              })),
            }
          : {}),
      },
      logprobs: null,
      finish_reason: wireFinishReason(c.finishReason),
    })),
    usage: wireUsage(res.usage),
  };
}

/**
 * Converts normalized stream events into OpenAI `chat.completion.chunk` objects.
 * Stateful: emits the leading role chunk once per choice.
 */
export class ChunkSerializer {
  private readonly roleSent = new Set<number>();

  constructor(private readonly ctx: { id: string; created: number; model: string; includeUsage: boolean }) {}

  private chunk(choices: unknown[], extra: Record<string, unknown> = {}) {
    return { id: this.ctx.id, object: "chat.completion.chunk", created: this.ctx.created, model: this.ctx.model, choices, ...extra };
  }

  private roleChunkIfNeeded(choiceIndex: number): object[] {
    if (this.roleSent.has(choiceIndex)) return [];
    this.roleSent.add(choiceIndex);
    return [
      this.chunk([{ index: choiceIndex, delta: { role: "assistant", content: "" }, logprobs: null, finish_reason: null }]),
    ];
  }

  /** Returns zero or more chunk objects to send for this event. */
  serialize(ev: NormalizedStreamEvent): object[] {
    switch (ev.type) {
      case "start":
        return this.roleChunkIfNeeded(0);
      case "content_delta":
        return [
          ...this.roleChunkIfNeeded(ev.choiceIndex),
          this.chunk([{ index: ev.choiceIndex, delta: { content: ev.text }, logprobs: null, finish_reason: null }]),
        ];
      case "reasoning_delta":
        return [
          ...this.roleChunkIfNeeded(ev.choiceIndex),
          this.chunk([{ index: ev.choiceIndex, delta: { reasoning_content: ev.text }, logprobs: null, finish_reason: null }]),
        ];
      case "tool_call_delta": {
        const fn: Record<string, string> = {};
        if (ev.name !== undefined) fn["name"] = ev.name;
        fn["arguments"] = ev.argumentsDelta ?? "";
        const call: Record<string, unknown> = { index: ev.index };
        if (ev.id !== undefined) {
          call["id"] = ev.id;
          call["type"] = "function";
        }
        call["function"] = fn;
        return [
          ...this.roleChunkIfNeeded(ev.choiceIndex),
          this.chunk([{ index: ev.choiceIndex, delta: { tool_calls: [call] }, logprobs: null, finish_reason: null }]),
        ];
      }
      case "finish":
        return [
          ...this.roleChunkIfNeeded(ev.choiceIndex),
          this.chunk([{ index: ev.choiceIndex, delta: {}, logprobs: null, finish_reason: wireFinishReason(ev.finishReason) }]),
        ];
      case "usage": {
        const usage = wireUsage(ev.usage);
        if (!this.ctx.includeUsage || !usage) return [];
        return [this.chunk([], { usage })];
      }
    }
  }
}

export function toModelObject(m: ModelConfig, created: number) {
  return {
    id: m.id,
    object: "model" as const,
    created,
    owned_by: m.providerId,
    // Routy extensions (ignored by OpenAI clients).
    routy: {
      aliases: m.aliases,
      provider_id: m.providerId,
      display_name: m.displayName ?? null,
      context_window: m.contextWindow ?? null,
      capabilities: m.capabilities,
      pricing: m.pricing
        ? {
            input_per_million_tokens: m.pricing.inputPerMillionTokens,
            output_per_million_tokens: m.pricing.outputPerMillionTokens,
            cache_read_per_million_tokens: m.pricing.cacheReadPerMillionTokens ?? null,
            cache_write_per_million_tokens: m.pricing.cacheWritePerMillionTokens ?? null,
            currency: m.pricing.currency,
            version: m.pricing.version,
          }
        : null,
    },
  };
}

/**
 * The automatic-routing pseudo-model. Capabilities are the union of what servable
 * models offer; a request is still rejected (400 no_eligible_model) if no single
 * model satisfies all of its requirements.
 */
export function toAutoModelObject(ids: string[], servable: ModelConfig[], created: number) {
  const any = (k: keyof ModelConfig["capabilities"]) => servable.some((m) => m.capabilities[k]);
  return {
    id: ids[0]!,
    object: "model" as const,
    created,
    owned_by: "routy",
    routy: {
      routing: true,
      aliases: ids.slice(1),
      provider_id: null,
      display_name: "Routy automatic routing",
      context_window: null,
      capabilities: { streaming: any("streaming"), toolCalling: any("toolCalling"), jsonMode: any("jsonMode"), vision: any("vision") },
      pricing: null,
      candidates: servable.map((m) => m.id),
    },
  };
}
