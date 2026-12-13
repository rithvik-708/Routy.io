import { toErrorEnvelope } from "../../utils/errors.js";
import { newCompletionId } from "../../utils/ids.js";
import {
  parseChatCompletionRequest,
  toModelParameters,
  toNormalizedMessages,
  toToolChoice,
  toToolDefinitions,
  type ChatCompletionRequest,
} from "../schemas/chat-completion.schema.js";
import { ChunkSerializer, toChatCompletion } from "../serializers/openai.js";
import type { ParsedWireRequest, WireAdapter } from "./wire-adapter.js";

export interface ParsedChatCompletion extends ParsedWireRequest {
  body: ChatCompletionRequest;
}

/** OpenAI Chat Completions: POST /v1/chat/completions. */
export const chatCompletionsAdapter: WireAdapter<ParsedChatCompletion> = {
  format: "chat_completions",
  parse(raw) {
    const body = parseChatCompletionRequest(raw);
    const tools = body.tools ? toToolDefinitions(body) : undefined;
    const toolChoice = body.tool_choice !== undefined ? toToolChoice(body) : undefined;
    return {
      body,
      model: body.model,
      stream: body.stream === true,
      routing: body.routing,
      inference: {
        model: body.model,
        messages: toNormalizedMessages(body),
        params: toModelParameters(body),
        ...(tools ? { tools } : {}),
        ...(toolChoice !== undefined ? { toolChoice } : {}),
        ...(body.user !== undefined ? { user: body.user } : {}),
        stream: body.stream === true,
      },
      logContent: () => ({ messages: body.messages, tools: body.tools?.map((t) => t.function.name) }),
    };
  },
  newId: newCompletionId,
  respond: (res, _parsed, ctx) => toChatCompletion(res, ctx),
  stream(parsed, ctx) {
    const serializer = new ChunkSerializer({ ...ctx, includeUsage: parsed.body.stream_options?.include_usage === true });
    return {
      open: () => [],
      encode: (ev) => serializer.serialize(ev).map((data) => ({ data })),
      close: () => [{ data: "[DONE]" }],
      error: (err, requestId) => [{ data: toErrorEnvelope(err, requestId) }],
    };
  },
};
