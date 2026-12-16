import { newAnthropicMessageId } from "../../utils/ids.js";
import {
  parseAnthropicMessagesRequest,
  toAnthropicNativeContent,
  toAnthropicModelParameters,
  toAnthropicToolChoice,
  toAnthropicToolDefinitions,
  toNormalizedAnthropicMessages,
  type AnthropicMessagesRequest,
} from "../schemas/anthropic-messages.schema.js";
import { AnthropicStreamEncoder, toAnthropicMessage } from "../serializers/anthropic.js";
import type { ParsedWireRequest, WireAdapter } from "./wire-adapter.js";

export interface ParsedAnthropicMessages extends ParsedWireRequest {
  body: AnthropicMessagesRequest;
  /** The client enabled extended thinking: the model's reasoning is returned as thinking blocks. */
  thinking: boolean;
}

/** Anthropic Messages: POST /v1/messages. */
export const anthropicMessagesAdapter: WireAdapter<ParsedAnthropicMessages> = {
  format: "messages",
  parse(raw) {
    const body = parseAnthropicMessagesRequest(raw);
    const tools = toAnthropicToolDefinitions(body);
    const toolChoice = toAnthropicToolChoice(body);
    const user = body.metadata?.user_id ?? undefined;
    return {
      body,
      model: body.model,
      stream: body.stream === true,
      routing: body.routing,
      thinking: body.thinking !== undefined && body.thinking.type !== "disabled",
      inference: {
        model: body.model,
        messages: toNormalizedAnthropicMessages(body),
        params: toAnthropicModelParameters(body),
        ...(tools ? { tools } : {}),
        ...(toolChoice !== undefined ? { toolChoice } : {}),
        ...(user ? { user } : {}),
        stream: body.stream === true,
        anthropicNative: toAnthropicNativeContent(body),
      },
      logContent: () => ({ system: body.system, messages: body.messages, tools: body.tools?.map((t) => t.name) }),
    };
  },
  newId: newAnthropicMessageId,
  respond: (res, parsed, ctx) => toAnthropicMessage(res, { id: ctx.id, model: ctx.model, thinking: parsed.thinking }),
  stream(parsed, ctx) {
    const enc = new AnthropicStreamEncoder({ id: ctx.id, model: ctx.model, thinking: parsed.thinking });
    return { open: () => enc.start(), encode: (ev) => enc.encode(ev), close: () => enc.finish(), error: (err, id) => enc.error(err, id) };
  },
};
