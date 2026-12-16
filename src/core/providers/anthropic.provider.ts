import { z } from "zod";
import type {
  AnthropicNativeContent,
  ChatMessage,
  ContentPart,
  FinishReason,
  MessageContent,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedStreamEvent,
  TokenUsage,
  ToolCall,
  ToolChoice,
} from "../inference/inference.types.js";
import { fromAnthropicUsage, type AnthropicUsage } from "../inference/usage.js";
import { ProviderError, sanitizeUpstreamText } from "../../utils/errors.js";
import { SseParser } from "../streaming/stream-parser.js";
import {
  OpenAICompatibleProvider,
  resolveTimeouts,
  UpstreamTimeout,
  type OpenAICompatibleConfig,
  type TimeoutPhase,
} from "./openai-compatible.provider.js";
import type { ProviderCallOptions } from "./provider.interface.js";

/**
 * Native Anthropic Messages API upstream (#135).
 *
 * It reuses the OpenAI-compatible adapter's limiter, error classification, timeouts and health
 * check, and replaces only the wire format: POST {baseUrl}/messages with x-api-key and
 * anthropic-version, Anthropic content blocks, and Messages SSE events. The base class's
 * OpenAI request path is untouched.
 *
 * Usage is converted with fromAnthropicUsage: Anthropic's input_tokens exclude cache reads and
 * writes, Routy's inputTokens include them.
 *
 * Not sent upstream (no Messages equivalent): frequency/presence penalties, seed and
 * response_format. Reasoning text from earlier assistant turns is not replayed (thinking blocks
 * need Anthropic's signatures, which the normalized form does not carry).
 */
export const ANTHROPIC_VERSION = "2023-06-01";
/** Messages requires max_tokens; used when the client sent none. */
export const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;

export interface AnthropicProviderConfig extends Omit<OpenAICompatibleConfig, "supportsStreamUsage" | "maxTokensField"> {
  anthropicVersion?: string;
  defaultMaxTokens?: number;
}

// ---- Wire schemas (permissive: unknown fields and block types are ignored) ---------

const wireUsage = z
  .object({
    input_tokens: z.number().int().nonnegative().nullish(),
    output_tokens: z.number().int().nonnegative().nullish(),
    cache_read_input_tokens: z.number().int().nonnegative().nullish(),
    cache_creation_input_tokens: z.number().int().nonnegative().nullish(),
  })
  .nullish();

const wireBlock = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  thinking: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
});

const wireMessage = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  content: z.array(wireBlock),
  stop_reason: z.string().nullish(),
  usage: wireUsage,
});

// ---- Mapping helpers ---------------------------------------------------------------

export function anthropicFinishReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return "unknown";
  }
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;

function partToBlock(part: ContentPart): Record<string, unknown> {
  if (part.type === "text") return { type: "text", text: part.text };
  const m = DATA_URL.exec(part.imageUrl.url);
  // Anthropic accepts image/jpeg only; image/jpg is a common alias.
  const mediaType = m?.[1] === "image/jpg" ? "image/jpeg" : m?.[1];
  return m
    ? { type: "image", source: { type: "base64", media_type: mediaType, data: m[2] } }
    : { type: "image", source: { type: "url", url: part.imageUrl.url } };
}

function contentBlocks(content: MessageContent | null): Record<string, unknown>[] {
  if (content === null) return [];
  // Messages rejects empty or whitespace-only text blocks.
  if (typeof content === "string") return content.trim() === "" ? [] : [{ type: "text", text: content }];
  return content.filter((p) => p.type !== "text" || p.text.trim() !== "").map(partToBlock);
}

function textOf(content: MessageContent): string {
  return typeof content === "string" ? content : content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

function parseArguments(args: string): unknown {
  if (args.trim() === "") return {};
  try {
    const v: unknown = JSON.parse(args);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? v : { value: v };
  } catch {
    // Messages requires an object; keep what the model produced rather than drop it.
    return { arguments: args };
  }
}

interface WireTurn {
  role: "user" | "assistant";
  content: Record<string, unknown>[];
}

/**
 * Normalized (Chat Completions shaped) messages → Messages `system` + `messages`.
 * System messages become the top-level system prompt; tool results become user turns of
 * tool_result blocks; consecutive turns of the same role are merged, as Messages requires
 * alternating roles.
 */
export function toAnthropicMessages(messages: ChatMessage[]): { system?: string; messages: WireTurn[] } {
  const system: string[] = [];
  const turns: WireTurn[] = [];
  const push = (role: WireTurn["role"], blocks: Record<string, unknown>[]) => {
    if (blocks.length === 0) return;
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else turns.push({ role, content: blocks });
  };
  for (const m of messages) {
    switch (m.role) {
      case "system":
        system.push(textOf(m.content));
        break;
      case "user":
        push("user", contentBlocks(m.content));
        break;
      case "assistant":
        push("assistant", [
          ...contentBlocks(m.content),
          ...(m.toolCalls ?? []).map((tc) => ({ type: "tool_use", id: tc.id, name: tc.function.name, input: parseArguments(tc.function.arguments) })),
        ]);
        break;
      case "tool":
        push("user", [{ type: "tool_result", tool_use_id: m.toolCallId, content: typeof m.content === "string" ? m.content : contentBlocks(m.content) }]);
        break;
    }
  }
  const joined = system.filter((s) => s !== "").join("\n\n");
  return { ...(joined ? { system: joined } : {}), messages: turns };
}

/** Messages requires alternating roles: merge consecutive same-role turns (e.g. after a dropped thinking-only turn). */
function mergeTurns(turns: AnthropicNativeContent["messages"]): WireTurn[] {
  const out: WireTurn[] = [];
  for (const t of turns) {
    // Messages refuses empty text blocks; the re-encoded path drops them too.
    const isBlank = (b: Record<string, unknown>) => b["type"] === "text" && typeof b["text"] === "string" && b["text"].trim() === "";
    const blocks = (typeof t.content === "string" ? [{ type: "text", text: t.content }] : t.content).filter((b) => !isBlank(b));
    if (blocks.length === 0) continue;
    const last = out[out.length - 1];
    if (last && last.role === t.role) last.content.push(...blocks);
    else out.push({ role: t.role, content: [...blocks] });
  }
  return out;
}

function toolChoiceToWire(choice: ToolChoice | undefined, parallel: boolean | undefined): Record<string, unknown> | undefined {
  let wire: Record<string, unknown> | undefined;
  if (choice === undefined) wire = parallel === false ? { type: "auto" } : undefined;
  else if (choice === "none") return { type: "none" };
  else if (choice === "auto") wire = { type: "auto" };
  else if (choice === "required") wire = { type: "any" };
  else wire = { type: "tool", name: choice.function.name };
  if (wire && parallel === false) wire["disable_parallel_tool_use"] = true;
  return wire;
}

function mergeUsage(base: AnthropicUsage | null, next: z.infer<typeof wireUsage>): AnthropicUsage | null {
  if (!next) return base;
  const out: AnthropicUsage = { ...base };
  for (const k of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const) {
    if (next[k] != null) out[k] = next[k];
  }
  return out;
}

// ---- Adapter -------------------------------------------------------------------------

export class AnthropicProvider extends OpenAICompatibleProvider {
  override readonly kind: string = "anthropic";
  private readonly anthropicVersion: string;
  private readonly defaultMaxTokens: number;

  constructor(cfg: AnthropicProviderConfig) {
    super({ ...cfg, supportsStreamUsage: true });
    this.anthropicVersion = cfg.anthropicVersion ?? ANTHROPIC_VERSION;
    this.defaultMaxTokens = cfg.defaultMaxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS;
  }

  /** The Messages request body. Exposed for contract tests. */
  override buildBody(req: NormalizedRequest, stream: boolean): Record<string, unknown> {
    const p = req.params;
    // An Anthropic client's own blocks go through unchanged (cache_control, documents: #136);
    // anything else is re-encoded from the normalized messages.
    const native = req.anthropicNative;
    const { system, messages } = native ? { system: native.system, messages: mergeTurns(native.messages) } : toAnthropicMessages(req.messages);
    const body: Record<string, unknown> = {
      model: req.providerModelId,
      max_tokens: p.maxTokens ?? this.defaultMaxTokens,
      messages,
    };
    if (system !== undefined) body["system"] = system;
    // Messages allows temperature 0-1 (OpenAI: 0-2), and recent Claude models refuse temperature
    // and top_p together: clamp, and send top_p only when temperature is absent.
    if (p.temperature !== undefined) body["temperature"] = Math.min(1, p.temperature);
    else if (p.topP !== undefined) body["top_p"] = p.topP;
    if (p.stop !== undefined && p.stop.length > 0) body["stop_sequences"] = p.stop;
    if (native?.tools?.length) {
      body["tools"] = native.tools;
    } else if (req.tools && req.tools.length > 0) {
      body["tools"] = req.tools.map((t) => ({
        name: t.function.name,
        ...(t.function.description !== undefined ? { description: t.function.description } : {}),
        input_schema: t.function.parameters ?? { type: "object", properties: {} },
      }));
    }
    const choice = req.tools && req.tools.length > 0 ? toolChoiceToWire(req.toolChoice, p.parallelToolCalls) : undefined;
    if (choice) body["tool_choice"] = choice;
    if (req.user !== undefined) body["metadata"] = { user_id: req.user };
    if (stream) body["stream"] = true;
    return body;
  }

  protected override headers(): Record<string, string> {
    return {
      ...this.cfg.headers,
      "content-type": "application/json",
      accept: "application/json",
      "x-api-key": this.cfg.apiKey,
      "anthropic-version": this.anthropicVersion,
    };
  }

  override async generate(req: NormalizedRequest, opts: ProviderCallOptions): Promise<NormalizedResponse> {
    const release = await this.admit(opts.signal, req);
    try {
      return await this.generateMessages(req, opts);
    } finally {
      release();
    }
  }

  override async *stream(req: NormalizedRequest, opts: ProviderCallOptions): AsyncGenerator<NormalizedStreamEvent> {
    const release = await this.admit(opts.signal, req);
    try {
      yield* this.streamMessages(req, opts);
    } finally {
      release();
    }
  }

  private async postMessages(req: NormalizedRequest, stream: boolean, signal: AbortSignal): Promise<Response> {
    const res = await this.fetchImpl(`${this.cfg.baseUrl}/messages`, {
      method: "POST",
      headers: { ...this.headers(), ...(stream ? { accept: "text/event-stream" } : {}) },
      body: JSON.stringify(this.buildBody(req, stream)),
      signal,
    });
    if (!res.ok) throw await this.errorFromResponse(res, req);
    return res;
  }

  private async generateMessages(req: NormalizedRequest, opts: ProviderCallOptions): Promise<NormalizedResponse> {
    const { totalMs } = resolveTimeouts(this.cfg.timeoutMs, opts.timeouts);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new UpstreamTimeout("total", totalMs)), totalMs);
    const signal = AbortSignal.any([opts.signal, timeout.signal]);
    try {
      const res = await this.postMessages(req, false, signal);
      let raw: unknown;
      try {
        raw = await res.json();
      } catch (err) {
        throw this.mapThrown(err, opts.signal, timeout.signal, res.status, "Upstream returned invalid JSON.");
      }
      const parsed = wireMessage.safeParse(raw);
      if (!parsed.success) {
        throw new ProviderError({
          kind: "bad_response",
          providerId: this.id,
          upstreamStatus: res.status,
          message: "The upstream provider returned a message without a valid 'content' array.",
        });
      }
      const data = parsed.data;
      let text = "";
      let reasoning = "";
      const toolCalls: ToolCall[] = [];
      for (const b of data.content) {
        if (b.type === "text" && b.text !== undefined) text += b.text;
        else if (b.type === "thinking" && b.thinking !== undefined) reasoning += b.thinking;
        else if (b.type === "tool_use") {
          toolCalls.push({
            id: b.id ?? `toolu_${toolCalls.length}`,
            type: "function",
            function: { name: b.name ?? "", arguments: JSON.stringify(b.input ?? {}) },
          });
        }
      }
      return {
        ...(data.id ? { providerResponseId: data.id } : {}),
        providerModelId: data.model ?? req.providerModelId,
        upstreamStatus: res.status,
        usage: fromAnthropicUsage(data.usage),
        choices: [
          {
            index: 0,
            finishReason: anthropicFinishReason(data.stop_reason),
            message: {
              role: "assistant",
              content: text === "" && toolCalls.length > 0 ? null : text,
              ...(toolCalls.length > 0 ? { toolCalls } : {}),
              ...(reasoning ? { reasoningContent: reasoning } : {}),
            },
          },
        ],
      };
    } catch (err) {
      throw this.mapThrown(err, opts.signal, timeout.signal, null);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Messages SSE → NormalizedStreamEvent. Same timer and commit rules as the OpenAI-compatible
   * stream: `start` is yielded once the first body chunk arrives, and nothing that is not
   * model output (message_start, ping) becomes a data event, so an `error` event before the
   * first token still fails before the response is committed and fallback stays possible.
   */
  private async *streamMessages(req: NormalizedRequest, opts: ProviderCallOptions): AsyncGenerator<NormalizedStreamEvent> {
    const limits = resolveTimeouts(this.cfg.timeoutMs, opts.timeouts);
    const idle = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const arm = (phase: TimeoutPhase, ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new UpstreamTimeout(phase, ms)), ms);
    };
    const signal = AbortSignal.any([opts.signal, idle.signal]);
    let status: number | null = null;
    arm("first_byte", limits.firstByteMs);
    try {
      const res = await this.postMessages(req, true, signal);
      status = res.status;
      if (!res.body) {
        throw new ProviderError({ kind: "bad_response", providerId: this.id, upstreamStatus: status, message: "Upstream stream had no body." });
      }
      if (opts.timeouts?.firstByteMs === undefined) arm("first_byte", limits.firstByteMs);

      const parser = new SseParser();
      const decoder = new TextDecoder();
      let usage: AnthropicUsage | null = null;
      let sawStop = false;
      let sawFinish = false;
      /** Content block index → position of the tool call within the message. */
      const toolIndex = new Map<number, number>();
      /** Tool blocks that received argument JSON (a zero-argument call gets "{}" at its stop). */
      const toolHasArgs = new Set<number>();
      const reader = res.body.getReader();

      const handle = (data: string): NormalizedStreamEvent[] => {
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          throw new ProviderError({ kind: "bad_response", providerId: this.id, upstreamStatus: status, message: "Upstream sent a malformed stream event." });
        }
        if (typeof json !== "object" || json === null || typeof (json as { type?: unknown }).type !== "string") {
          throw new ProviderError({ kind: "bad_response", providerId: this.id, upstreamStatus: status, message: "Upstream sent a stream event with an unexpected shape." });
        }
        const ev = json as Record<string, any>;
        switch (ev["type"]) {
          case "message_start": {
            const msg = ev["message"];
            usage = mergeUsage(usage, wireUsage.safeParse(msg?.usage).data);
            return [];
          }
          case "content_block_start": {
            const block = ev["content_block"];
            const index = Number(ev["index"]);
            if (block?.type === "tool_use") {
              const pos = toolIndex.size;
              toolIndex.set(index, pos);
              const out: NormalizedStreamEvent = { type: "tool_call_delta", choiceIndex: 0, index: pos };
              if (typeof block.id === "string") out.id = block.id;
              if (typeof block.name === "string") out.name = block.name;
              return [out];
            }
            if (block?.type === "text" && typeof block.text === "string" && block.text !== "") {
              return [{ type: "content_delta", choiceIndex: 0, text: block.text }];
            }
            return [];
          }
          case "content_block_delta": {
            const d = ev["delta"];
            if (d?.type === "text_delta" && typeof d.text === "string" && d.text !== "") return [{ type: "content_delta", choiceIndex: 0, text: d.text }];
            if (d?.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking !== "") return [{ type: "reasoning_delta", choiceIndex: 0, text: d.thinking }];
            if (d?.type === "input_json_delta" && typeof d.partial_json === "string" && d.partial_json !== "") {
              const pos = toolIndex.get(Number(ev["index"]));
              if (pos === undefined) return [];
              toolHasArgs.add(pos);
              return [{ type: "tool_call_delta", choiceIndex: 0, index: pos, argumentsDelta: d.partial_json }];
            }
            return [];
          }
          case "message_delta": {
            usage = mergeUsage(usage, wireUsage.safeParse(ev["usage"]).data);
            const reason = ev["delta"]?.stop_reason;
            if (typeof reason === "string") {
              sawFinish = true;
              return [{ type: "finish", choiceIndex: 0, finishReason: anthropicFinishReason(reason) }];
            }
            return [];
          }
          case "content_block_stop": {
            const pos = toolIndex.get(Number(ev["index"]));
            if (pos === undefined || toolHasArgs.has(pos)) return [];
            toolHasArgs.add(pos);
            return [{ type: "tool_call_delta", choiceIndex: 0, index: pos, argumentsDelta: "{}" }];
          }
          case "message_stop":
            sawStop = true;
            return [];
          case "error": {
            const err = ev["error"];
            const type = typeof err?.type === "string" ? err.type : "";
            const msg = typeof err?.message === "string" ? err.message : null;
            throw new ProviderError({
              kind: type === "rate_limit_error" ? "rate_limit" : "unavailable",
              providerId: this.id,
              upstreamStatus: status,
              ...(type === "rate_limit_error" ? { rateLimitScope: this.cfg.rateLimitScope } : {}),
              message: msg ? `Upstream stream error: ${sanitizeUpstreamText(msg)}` : "Upstream reported an error mid-stream.",
            });
          }
          default:
            // ping, signature deltas and future event types.
            return [];
        }
      };

      try {
        let firstRead: Awaited<ReturnType<typeof reader.read>> | undefined = await reader.read();
        clearTimeout(timer);
        yield { type: "start", upstreamStatus: res.status };
        while (!sawStop) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          if (firstRead) {
            chunk = firstRead;
            firstRead = undefined;
          } else {
            arm("idle", limits.idleMs);
            chunk = await reader.read();
            clearTimeout(timer);
          }
          const { value, done } = chunk;
          if (done) break;
          for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
            yield* handle(ev.data);
            if (sawStop) break;
          }
        }
        if (!sawStop) for (const ev of parser.end()) yield* handle(ev.data);
      } finally {
        reader.cancel().catch(() => {});
      }

      if (!sawStop && !sawFinish) {
        throw new ProviderError({ kind: "network", providerId: this.id, upstreamStatus: status, message: "The upstream stream ended unexpectedly." });
      }
      const u: TokenUsage = fromAnthropicUsage(usage);
      if (u.source === "provider") yield { type: "usage", usage: u };
    } catch (err) {
      throw this.mapThrown(err, opts.signal, idle.signal, status);
    } finally {
      clearTimeout(timer);
    }
  }
}
