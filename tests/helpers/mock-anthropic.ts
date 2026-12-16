import type { ServerResponse } from "node:http";

/** Anthropic Messages API wire fixtures for a mock upstream (see mock-upstream.ts). */

export interface AnthropicUsageWire {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export function anthropicMessage(opts: {
  text?: string;
  toolUse?: { id: string; name: string; input: unknown };
  stopReason?: string;
  usage?: AnthropicUsageWire;
}) {
  const content: unknown[] = [];
  if (opts.text !== undefined) content.push({ type: "text", text: opts.text });
  if (opts.toolUse) content.push({ type: "tool_use", ...opts.toolUse });
  return {
    id: "msg_upstream_1",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content,
    stop_reason: opts.stopReason ?? (opts.toolUse ? "tool_use" : "end_turn"),
    stop_sequence: null,
    usage: opts.usage ?? { input_tokens: 10, output_tokens: 5 },
  };
}

/** Write Messages SSE events (`event:` + `data:`), as api.anthropic.com does. */
export async function sendAnthropicSse(res: ServerResponse, events: Array<{ type: string } & Record<string, unknown>>, opts: { end?: boolean } = {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const ev of events) {
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    await new Promise((r) => setImmediate(r));
  }
  if (opts.end !== false) res.end();
}

const start = (usage: Partial<AnthropicUsageWire>) => ({
  type: "message_start",
  message: { id: "msg_upstream_s", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, usage: { output_tokens: 1, ...usage } },
});

export function anthropicTextStream(parts: string[], usage: AnthropicUsageWire = { input_tokens: 10, output_tokens: 5 }) {
  return [
    start({ input_tokens: usage.input_tokens, cache_read_input_tokens: usage.cache_read_input_tokens, cache_creation_input_tokens: usage.cache_creation_input_tokens }),
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "ping" },
    ...parts.map((text) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } },
    { type: "message_stop" },
  ];
}

export function anthropicToolStream() {
  return [
    start({ input_tokens: 30 }),
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checking." } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_w", name: "get_weather", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Oslo"}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } },
    { type: "message_stop" },
  ];
}

export function anthropicError(type: string, message: string) {
  return { type: "error", error: { type, message } };
}
