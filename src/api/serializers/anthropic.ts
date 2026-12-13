import type { FinishReason, NormalizedResponse, NormalizedStreamEvent, TokenUsage } from "../../core/inference/inference.types.js";
import type { SseFrame } from "../../core/streaming/sse.js";
import type { RoutyError } from "../../utils/errors.js";
import { toAnthropicErrorEnvelope } from "./anthropic-errors.js";

/**
 * Anthropic stop reasons. A Chat Completions upstream does not say which stop sequence matched,
 * so a stop at a stop sequence is reported as end_turn (stop_sequence is always null).
 */
export function anthropicStopReason(r: FinishReason | null): string {
  switch (r) {
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

function anthropicUsage(u: TokenUsage | null) {
  return {
    input_tokens: u?.inputTokens ?? 0,
    output_tokens: u?.outputTokens ?? 0,
    ...(typeof u?.cachedInputTokens === "number" ? { cache_read_input_tokens: u.cachedInputTokens } : {}),
  };
}

/** A tool call's arguments as the object Anthropic clients expect (invalid JSON: an empty object). */
function toolInput(args: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(args || "{}");
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function toAnthropicMessage(res: NormalizedResponse, ctx: { id: string; model: string; thinking: boolean }) {
  const choice = res.choices[0];
  const msg = choice?.message;
  const content: object[] = [];
  if (ctx.thinking && msg?.reasoningContent) content.push({ type: "thinking", thinking: msg.reasoningContent, signature: "" });
  const text = msg?.content === null || msg?.content === undefined ? "" : typeof msg.content === "string" ? msg.content : msg.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  if (text) content.push({ type: "text", text });
  for (const tc of msg?.toolCalls ?? []) content.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: toolInput(tc.function.arguments) });
  return {
    id: ctx.id,
    type: "message" as const,
    role: "assistant" as const,
    model: ctx.model,
    content,
    stop_reason: anthropicStopReason(choice?.finishReason ?? null),
    stop_sequence: null,
    usage: anthropicUsage(res.usage.source === "provider" ? res.usage : null),
  };
}

type OpenBlock = { kind: "text" | "thinking" } | { kind: "tool"; toolIndex: number };

/**
 * Normalized stream events -> Anthropic Messages SSE events: message_start, ping, then content
 * blocks (content_block_start / _delta / _stop: text_delta, thinking_delta, input_json_delta),
 * then message_delta (stop_reason, usage) and message_stop. Blocks are sequential: a new kind of
 * content (or another tool call) closes the open block first.
 */
export class AnthropicStreamEncoder {
  private index = -1;
  private open: OpenBlock | null = null;
  private stopReason: string | null = null;
  private usage: TokenUsage | null = null;

  constructor(private readonly ctx: { id: string; model: string; thinking: boolean }) {}

  private frame(type: string, body: Record<string, unknown> = {}): SseFrame {
    return { event: type, data: { type, ...body } };
  }

  start(): SseFrame[] {
    return [
      this.frame("message_start", {
        message: { id: this.ctx.id, type: "message", role: "assistant", model: this.ctx.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
      }),
      this.frame("ping"),
    ];
  }

  private closeBlock(): SseFrame[] {
    if (!this.open) return [];
    this.open = null;
    return [this.frame("content_block_stop", { index: this.index })];
  }

  private openBlock(block: OpenBlock, contentBlock: Record<string, unknown>): SseFrame[] {
    const frames = this.closeBlock();
    this.index += 1;
    this.open = block;
    frames.push(this.frame("content_block_start", { index: this.index, content_block: contentBlock }));
    return frames;
  }

  encode(ev: NormalizedStreamEvent): SseFrame[] {
    if ("choiceIndex" in ev && ev.choiceIndex !== 0) return [];
    switch (ev.type) {
      case "start":
        return [];
      case "reasoning_delta": {
        if (!this.ctx.thinking || !ev.text) return [];
        const frames = this.open?.kind === "thinking" ? [] : this.openBlock({ kind: "thinking" }, { type: "thinking", thinking: "", signature: "" });
        frames.push(this.frame("content_block_delta", { index: this.index, delta: { type: "thinking_delta", thinking: ev.text } }));
        return frames;
      }
      case "content_delta": {
        if (!ev.text) return [];
        const frames = this.open?.kind === "text" ? [] : this.openBlock({ kind: "text" }, { type: "text", text: "" });
        frames.push(this.frame("content_block_delta", { index: this.index, delta: { type: "text_delta", text: ev.text } }));
        return frames;
      }
      case "tool_call_delta": {
        const same = this.open?.kind === "tool" && this.open.toolIndex === ev.index;
        const frames = same ? [] : this.openBlock({ kind: "tool", toolIndex: ev.index }, { type: "tool_use", id: ev.id ?? `toolu_${ev.index}`, name: ev.name ?? "", input: {} });
        if (ev.argumentsDelta) frames.push(this.frame("content_block_delta", { index: this.index, delta: { type: "input_json_delta", partial_json: ev.argumentsDelta } }));
        return frames;
      }
      case "finish":
        this.stopReason = anthropicStopReason(ev.finishReason);
        return this.closeBlock();
      case "usage":
        this.usage = ev.usage.source === "provider" ? ev.usage : null;
        return [];
    }
  }

  finish(): SseFrame[] {
    return [
      ...this.closeBlock(),
      this.frame("message_delta", { delta: { stop_reason: this.stopReason ?? "end_turn", stop_sequence: null }, usage: anthropicUsage(this.usage) }),
      this.frame("message_stop"),
    ];
  }

  error(err: RoutyError, requestId: string): SseFrame[] {
    return [{ event: "error", data: toAnthropicErrorEnvelope(err, requestId) }];
  }
}
