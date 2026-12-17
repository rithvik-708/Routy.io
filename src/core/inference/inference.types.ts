/**
 * Provider-neutral representation of chat inference.
 *
 * These types are the contract between the API layer, the orchestration layer and
 * the provider adapters. They intentionally do not mirror any one vendor SDK, so
 * future protocols (Anthropic Messages, OpenAI Responses) can be mapped onto them.
 */

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; imageUrl: { url: string; detail?: "auto" | "low" | "high" } };

/** String content or multi-part content (text/images). */
export type MessageContent = string | ContentPart[];

export interface SystemMessage {
  role: "system";
  content: MessageContent;
  name?: string;
}

export interface UserMessage {
  role: "user";
  content: MessageContent;
  name?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface AssistantMessage {
  role: "assistant";
  content: MessageContent | null;
  name?: string;
  toolCalls?: ToolCall[];
  /** Reasoning text returned by some models; forwarded back when present. */
  reasoningContent?: string;
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  content: MessageContent;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export type ToolChoice =
  | "none"
  | "auto"
  | "required"
  | { type: "function"; function: { name: string } };

export type ResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; jsonSchema: { name: string; schema?: Record<string, unknown>; strict?: boolean; description?: string } };

export interface ModelParameters {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
  responseFormat?: ResponseFormat;
  parallelToolCalls?: boolean;
}

/**
 * The client's own Anthropic Messages blocks, kept for an Anthropic upstream (#136): the native
 * provider sends these instead of re-encoding `messages`, so `cache_control` breakpoints and
 * document blocks survive. Every other provider ignores it and uses `messages`. Never logged.
 */
export interface AnthropicNativeContent {
  system?: string | Record<string, unknown>[];
  /** Thinking blocks already removed (reasoning is never forwarded upstream). */
  messages: { role: "user" | "assistant"; content: string | Record<string, unknown>[] }[];
  tools?: Record<string, unknown>[];
  /** The request has document blocks: only a model with the `documents` capability on an Anthropic provider can serve it. */
  hasDocuments: boolean;
  /** The request marks prompt-cache breakpoints (cache_control). */
  usesPromptCache: boolean;
}

export interface NormalizedRequest {
  /** Upstream model identifier (already resolved from the public Routy model id). */
  providerModelId: string;
  messages: ChatMessage[];
  params: ModelParameters;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  /** End-user identifier forwarded for provider abuse monitoring, never logged. */
  user?: string;
  /** Inbound Anthropic Messages blocks, for an Anthropic upstream only (see AnthropicNativeContent). */
  anthropicNative?: AnthropicNativeContent;
}

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error" | "unknown";

/**
 * Token semantics are normalised to OpenAI's: `inputTokens` is EVERY prompt token, including
 * tokens read from the prompt cache (`cachedInputTokens`) and tokens written to it
 * (`cacheWriteInputTokens`). OpenAI's `prompt_tokens` already includes cached tokens.
 * Anthropic's `input_tokens` EXCLUDES them, so Anthropic usage must go through
 * `fromAnthropicUsage` (src/core/inference/usage.ts), and Anthropic responses back to clients
 * subtract them again. Mixing the two counts cached tokens twice or misses them.
 */
export interface TokenUsage {
  /** All prompt tokens, cache reads and cache writes included (see above). */
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** Subset of outputTokens spent on reasoning, when the provider reports it. */
  reasoningTokens?: number | null;
  /** Subset of inputTokens served from the provider's prompt cache, when reported. */
  cachedInputTokens?: number | null;
  /** Subset of inputTokens written to the provider's prompt cache (Anthropic), when reported. */
  cacheWriteInputTokens?: number | null;
  /**
   * "provider": counts were reported by the upstream provider.
   * "unavailable": the provider reported nothing; counts are null (never fabricated).
   */
  source: "provider" | "unavailable";
}

export const UNAVAILABLE_USAGE: TokenUsage = Object.freeze({
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  source: "unavailable",
}) as TokenUsage;

export interface NormalizedChoice {
  index: number;
  message: AssistantMessage;
  finishReason: FinishReason;
}

export interface NormalizedResponse {
  /** Upstream response id, if any (not exposed to clients; Routy issues its own id). */
  providerResponseId?: string;
  providerModelId: string;
  choices: NormalizedChoice[];
  usage: TokenUsage;
  /** HTTP status returned by the upstream provider. */
  upstreamStatus: number;
}

export type NormalizedStreamEvent =
  | { type: "start"; upstreamStatus: number; providerResponseId?: string }
  | { type: "content_delta"; choiceIndex: number; text: string }
  | { type: "reasoning_delta"; choiceIndex: number; text: string }
  | {
      type: "tool_call_delta";
      choiceIndex: number;
      /** Position of the tool call within the assistant message. */
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "finish"; choiceIndex: number; finishReason: FinishReason }
  | { type: "usage"; usage: TokenUsage };
