import { z } from "zod";
import type {
  ChatMessage,
  FinishReason,
  MessageContent,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedStreamEvent,
  TokenUsage,
  ToolCall,
  ToolChoice,
} from "../inference/inference.types.js";
import { UNAVAILABLE_USAGE } from "../inference/inference.types.js";
import { ProviderError, sanitizeUpstreamText, type ProviderErrorKind, type RateLimitScope } from "../../utils/errors.js";
import { SseParser } from "../streaming/stream-parser.js";
import type { LLMProvider, ProviderCallOptions, ProviderHealth } from "./provider.interface.js";
import { LimiterRejected, ProviderLimiter, type ProviderLimits } from "./provider-limiter.js";

export interface OpenAICompatibleConfig {
  id: string;
  baseUrl: string;
  apiKey: string;
  /**
   * Default upstream timeout (REQUEST_TIMEOUT_MS), overridable per model through
   * ProviderCallOptions.timeouts. Non-streaming: total request time. Streaming: the
   * limit for the response headers and again for the first body chunk (a per-model
   * firstByteMs is one limit for both), then the longest wait for each next body chunk,
   * counted only while Routy waits on the upstream (never while the consumer is slow).
   */
  timeoutMs: number;
  /** Ask the upstream to append token usage to streams (stream_options.include_usage). */
  supportsStreamUsage?: boolean;
  /** Wire name for the output token limit. */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Extra static headers (never logged). */
  headers?: Record<string, string>;
  /** Injectable fetch, for tests. */
  fetchImpl?: typeof fetch;
  /** Rate and concurrency limits toward this provider (one API key). Unset = unlimited. */
  limits?: ProviderLimits;
  /**
   * What an upstream 429 from this provider limits. "key" (default): the whole API key, so
   * the provider limiter pauses every call for the Retry-After and routing never falls back
   * to a sibling model of this provider. "model": only the model that answered 429; the
   * limiter holds that model alone for the Retry-After (a call to it is refused at once), and
   * its siblings stay callable (fallback may use them).
   */
  rateLimitScope?: RateLimitScope;
}

// ---- Upstream wire schemas (permissive: unknown fields are ignored) ------------

const wireToolCall = z.object({
  id: z.string().optional(),
  type: z.string().optional(),
  function: z.object({ name: z.string().optional(), arguments: z.string().nullish() }).optional(),
});

const wireUsage = z
  .object({
    prompt_tokens: z.number().int().nonnegative().nullish(),
    completion_tokens: z.number().int().nonnegative().nullish(),
    total_tokens: z.number().int().nonnegative().nullish(),
    prompt_tokens_details: z
      .object({
        cached_tokens: z.number().int().nonnegative().nullish(),
        /** Cache writes, as OpenRouter reports them. */
        cache_write_tokens: z.number().int().nonnegative().nullish(),
      })
      .nullish(),
    /** Cache writes, as LiteLLM and Anthropic-backed OpenAI-compatible proxies report them. */
    cache_creation_input_tokens: z.number().int().nonnegative().nullish(),
    completion_tokens_details: z.object({ reasoning_tokens: z.number().int().nonnegative().nullish() }).nullish(),
  })
  .nullish();

const wireCompletion = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        index: z.number().int().optional(),
        message: z.object({
          role: z.string().optional(),
          content: z.string().nullish(),
          reasoning_content: z.string().nullish(),
          tool_calls: z.array(wireToolCall).nullish(),
        }),
        finish_reason: z.string().nullish(),
      }),
    )
    .min(1),
  usage: wireUsage,
});

const wireChunk = z.object({
  id: z.string().optional(),
  choices: z
    .array(
      z.object({
        index: z.number().int().optional(),
        delta: z
          .object({
            role: z.string().nullish(),
            content: z.string().nullish(),
            reasoning_content: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number().int().optional(),
                  id: z.string().nullish(),
                  type: z.string().nullish(),
                  function: z
                    .object({ name: z.string().nullish(), arguments: z.string().nullish() })
                    .nullish(),
                }),
              )
              .nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .nullish(),
  usage: wireUsage,
  error: z.unknown().optional(),
});

type WireChunk = z.infer<typeof wireChunk>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const optStr = (v: unknown) => v === undefined || v === null || typeof v === "string";
const optInt = (v: unknown) => v === undefined || (typeof v === "number" && Number.isInteger(v));

/**
 * The same acceptance as `wireChunk.safeParse` (unknown fields ignored, wrong types of the
 * known fields rejected), checked by hand: this runs once per streamed token, and a zod
 * parse of the whole chunk cost more than everything else Routy does per token. Usage
 * appears once per stream and is still parsed with zod.
 */
export function parseWireChunk(json: unknown): WireChunk | null {
  if (!isObj(json)) return null;
  if (json["id"] !== undefined && typeof json["id"] !== "string") return null;
  const choices = json["choices"];
  if (choices !== undefined && choices !== null) {
    if (!Array.isArray(choices)) return null;
    for (const c of choices) {
      if (!isObj(c) || !optInt(c["index"]) || !optStr(c["finish_reason"])) return null;
      const d = c["delta"];
      if (d === undefined || d === null) continue;
      if (!isObj(d) || !optStr(d["role"]) || !optStr(d["content"]) || !optStr(d["reasoning_content"])) return null;
      const tcs = d["tool_calls"];
      if (tcs === undefined || tcs === null) continue;
      if (!Array.isArray(tcs)) return null;
      for (const tc of tcs) {
        if (!isObj(tc) || !optInt(tc["index"]) || !optStr(tc["id"]) || !optStr(tc["type"])) return null;
        const fn = tc["function"];
        if (fn !== undefined && fn !== null && (!isObj(fn) || !optStr(fn["name"]) || !optStr(fn["arguments"]))) return null;
      }
    }
  }
  let usage: WireChunk["usage"] = undefined;
  if (json["usage"] !== undefined) {
    const u = wireUsage.safeParse(json["usage"]);
    if (!u.success) return null;
    usage = u.data;
  }
  return { ...(json as WireChunk), usage };
}

// ---- Mapping helpers -------------------------------------------------------------

export function normalizeFinishReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "stop":
    case "eos":
    case "end_turn":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

export function normalizeUsage(raw: z.infer<typeof wireUsage>): TokenUsage {
  if (!raw) return { ...UNAVAILABLE_USAGE };
  const input = raw.prompt_tokens ?? null;
  const output = raw.completion_tokens ?? null;
  if (input === null && output === null && (raw.total_tokens ?? null) === null) return { ...UNAVAILABLE_USAGE };
  const total = raw.total_tokens ?? (input !== null && output !== null ? input + output : null);
  const usage: TokenUsage = { inputTokens: input, outputTokens: output, totalTokens: total, source: "provider" };
  const reasoning = raw.completion_tokens_details?.reasoning_tokens;
  const cached = raw.prompt_tokens_details?.cached_tokens;
  if (typeof reasoning === "number") usage.reasoningTokens = reasoning;
  if (typeof cached === "number") usage.cachedInputTokens = cached;
  const writes = raw.prompt_tokens_details?.cache_write_tokens ?? raw.cache_creation_input_tokens;
  if (typeof writes === "number") usage.cacheWriteInputTokens = writes;
  return usage;
}

function contentToWire(content: MessageContent | null): unknown {
  if (content === null || typeof content === "string") return content;
  return content.map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : { type: "image_url", image_url: { url: part.imageUrl.url, ...(part.imageUrl.detail ? { detail: part.imageUrl.detail } : {}) } },
  );
}

function messageToWire(m: ChatMessage): Record<string, unknown> {
  switch (m.role) {
    case "system":
    case "user":
      return { role: m.role, content: contentToWire(m.content), ...(m.name ? { name: m.name } : {}) };
    case "assistant":
      return {
        role: "assistant",
        content: contentToWire(m.content),
        ...(m.name ? { name: m.name } : {}),
        ...(m.toolCalls && m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.function.name, arguments: tc.function.arguments },
              })),
            }
          : {}),
      };
    case "tool":
      return { role: "tool", tool_call_id: m.toolCallId, content: contentToWire(m.content) };
  }
}

function toolChoiceToWire(choice: ToolChoice): unknown {
  return typeof choice === "string" ? choice : { type: "function", function: { name: choice.function.name } };
}

export function retryAfterSeconds(headers: Headers): number | null {
  const v = headers.get("retry-after");
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return n;
  const date = Date.parse(v);
  return Number.isNaN(date) ? null : Math.max(0, Math.round((date - Date.now()) / 1000));
}

export function extractUpstreamMessage(body: string): string | null {
  try {
    const json = JSON.parse(body) as Record<string, unknown>;
    const err = json["error"];
    if (typeof err === "string") return err;
    if (err && typeof err === "object" && typeof (err as Record<string, unknown>)["message"] === "string") {
      return (err as Record<string, string>)["message"] ?? null;
    }
    for (const key of ["detail", "message", "title"]) {
      if (typeof json[key] === "string") return json[key] as string;
    }
  } catch {
    // Non-JSON body; do not echo it to clients.
  }
  return null;
}

export type TimeoutPhase = "first_byte" | "idle" | "total";

/** Abort reason used internally to distinguish provider timeouts from client cancellation. */
export class UpstreamTimeout extends Error {
  constructor(
    readonly phase: TimeoutPhase,
    readonly limitMs: number,
  ) {
    super(`upstream timeout (${phase}, ${limitMs} ms)`);
    this.name = "UpstreamTimeout";
  }
}

const TIMEOUT_MESSAGES: Record<TimeoutPhase, string> = {
  first_byte: "The upstream provider did not start responding within",
  idle: "The upstream provider stopped sending data for longer than",
  total: "The upstream provider did not respond within",
};

function formatLimit(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

/** The limits that apply to one call: per-model overrides, else the adapter default. */
export function resolveTimeouts(defaultMs: number, overrides: ProviderCallOptions["timeouts"]): { firstByteMs: number; idleMs: number; totalMs: number } {
  return {
    firstByteMs: overrides?.firstByteMs ?? defaultMs,
    idleMs: overrides?.idleMs ?? defaultMs,
    // A non-streaming response only starts once generation is done, so it gets at least the first-byte allowance.
    totalMs: overrides?.totalMs ?? Math.max(defaultMs, overrides?.firstByteMs ?? 0),
  };
}

// ---- Adapter -------------------------------------------------------------------------

export class OpenAICompatibleProvider implements LLMProvider {
  readonly id: string;
  readonly kind: string = "openai-compatible";
  protected readonly cfg: Required<Omit<OpenAICompatibleConfig, "headers" | "fetchImpl" | "limits">> & {
    headers: Record<string, string>;
  };
  protected readonly fetchImpl: typeof fetch;
  /** Null when no limits are configured. */
  readonly limiter: ProviderLimiter | null;

  constructor(cfg: OpenAICompatibleConfig) {
    this.id = cfg.id;
    this.cfg = {
      id: cfg.id,
      baseUrl: cfg.baseUrl.replace(/\/+$/, ""),
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
      supportsStreamUsage: cfg.supportsStreamUsage ?? true,
      maxTokensField: cfg.maxTokensField ?? "max_tokens",
      headers: cfg.headers ?? {},
      rateLimitScope: cfg.rateLimitScope ?? "key",
    };
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    const limiter = cfg.limits ? new ProviderLimiter(cfg.limits) : null;
    this.limiter = limiter?.enabled ? limiter : null;
  }

  /**
   * Wait for the provider limiter (if any). Runs before any upstream timer is armed, so
   * queueing never counts against the provider's own time limits. A refused wait is a 429
   * with Retry-After, the same contract as an upstream rate limit.
   */
  protected async admit(signal: AbortSignal, req: NormalizedRequest): Promise<() => void> {
    if (!this.limiter) return () => {};
    this.refuseIfModelHeld(req);
    try {
      const release = await this.limiter.acquire(signal);
      try {
        // The model may have answered 429 while this call waited in the queue.
        this.refuseIfModelHeld(req);
      } catch (err) {
        release();
        throw err;
      }
      return release;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof LimiterRejected) {
        throw new ProviderError({
          kind: "rate_limit",
          providerId: this.id,
          // Routy's own queue for this provider: it holds every model of the provider.
          rateLimitScope: "key",
          retryAfterSeconds: err.retryAfterSeconds,
          message: `Routy is holding requests to provider '${this.id}' to stay within its rate limit, and this one waited too long. Retry later.`,
        });
      }
      throw new ProviderError({ kind: "cancelled", providerId: this.id, cause: err });
    }
  }

  /**
   * The model answered a per-model 429 with a Retry-After that has not passed yet: refuse
   * without calling the upstream again (it would only answer 429 and spend a request of the
   * provider's rate budget), so routing falls back to a sibling right away.
   */
  private refuseIfModelHeld(req: NormalizedRequest): void {
    const held = this.limiter?.modelHoldSeconds(req.providerModelId) ?? 0;
    if (held === 0) return;
    throw new ProviderError({
      kind: "rate_limit",
      providerId: this.id,
      rateLimitScope: "model",
      retryAfterSeconds: held,
      message: `The upstream provider is rate limiting model '${req.providerModelId}'. Retry later.`,
    });
  }

  /** Build the upstream request body. Exposed for contract tests. */
  buildBody(req: NormalizedRequest, stream: boolean): Record<string, unknown> {
    const p = req.params;
    const body: Record<string, unknown> = {
      model: req.providerModelId,
      messages: req.messages.map(messageToWire),
    };
    if (p.temperature !== undefined) body["temperature"] = p.temperature;
    if (p.topP !== undefined) body["top_p"] = p.topP;
    if (p.maxTokens !== undefined) body[this.cfg.maxTokensField] = p.maxTokens;
    if (p.stop !== undefined && p.stop.length > 0) body["stop"] = p.stop;
    if (p.frequencyPenalty !== undefined) body["frequency_penalty"] = p.frequencyPenalty;
    if (p.presencePenalty !== undefined) body["presence_penalty"] = p.presencePenalty;
    if (p.seed !== undefined) body["seed"] = p.seed;
    if (p.responseFormat !== undefined) {
      const rf = p.responseFormat;
      body["response_format"] =
        rf.type === "json_schema"
          ? { type: "json_schema", json_schema: { ...rf.jsonSchema } }
          : { type: rf.type };
    }
    if (req.tools && req.tools.length > 0) {
      body["tools"] = req.tools.map((t) => ({ type: "function", function: { ...t.function } }));
      if (p.parallelToolCalls !== undefined) body["parallel_tool_calls"] = p.parallelToolCalls;
    }
    if (req.toolChoice !== undefined) body["tool_choice"] = toolChoiceToWire(req.toolChoice);
    if (req.user !== undefined) body["user"] = req.user;
    if (stream) {
      body["stream"] = true;
      if (this.cfg.supportsStreamUsage) body["stream_options"] = { include_usage: true };
    }
    return body;
  }

  protected headers(): Record<string, string> {
    return {
      ...this.cfg.headers,
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${this.cfg.apiKey}`,
    };
  }

  async generate(req: NormalizedRequest, opts: ProviderCallOptions): Promise<NormalizedResponse> {
    const release = await this.admit(opts.signal, req);
    try {
      return await this.generateAdmitted(req, opts);
    } finally {
      release();
    }
  }

  private async generateAdmitted(req: NormalizedRequest, opts: ProviderCallOptions): Promise<NormalizedResponse> {
    const { totalMs } = resolveTimeouts(this.cfg.timeoutMs, opts.timeouts);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new UpstreamTimeout("total", totalMs)), totalMs);
    const signal = AbortSignal.any([opts.signal, timeout.signal]);
    try {
      const res = await this.post(req, false, signal);
      let raw: unknown;
      try {
        raw = await res.json();
      } catch (err) {
        throw this.mapThrown(err, opts.signal, timeout.signal, res.status, "Upstream returned invalid JSON.");
      }
      const parsed = wireCompletion.safeParse(raw);
      if (!parsed.success) {
        throw new ProviderError({
          kind: "bad_response",
          providerId: this.id,
          upstreamStatus: res.status,
          message: "The upstream provider returned a response without a valid 'choices' array.",
        });
      }
      const data = parsed.data;
      return {
        ...(data.id ? { providerResponseId: data.id } : {}),
        providerModelId: data.model ?? req.providerModelId,
        upstreamStatus: res.status,
        usage: normalizeUsage(data.usage),
        choices: data.choices.map((c, i) => {
          const toolCalls: ToolCall[] = (c.message.tool_calls ?? []).map((tc, j) => ({
            id: tc.id ?? `call_${i}_${j}`,
            type: "function",
            function: { name: tc.function?.name ?? "", arguments: tc.function?.arguments ?? "" },
          }));
          return {
            index: c.index ?? i,
            finishReason: normalizeFinishReason(c.finish_reason),
            message: {
              role: "assistant",
              content: c.message.content ?? null,
              ...(toolCalls.length > 0 ? { toolCalls } : {}),
              ...(c.message.reasoning_content ? { reasoningContent: c.message.reasoning_content } : {}),
            },
          };
        }),
      };
    } catch (err) {
      throw this.mapThrown(err, opts.signal, timeout.signal, null);
    } finally {
      clearTimeout(timer);
    }
  }

  async *stream(req: NormalizedRequest, opts: ProviderCallOptions): AsyncGenerator<NormalizedStreamEvent> {
    // The slot is held until the stream ends (or the consumer stops reading).
    const release = await this.admit(opts.signal, req);
    try {
      yield* this.streamAdmitted(req, opts);
    } finally {
      release();
    }
  }

  private async *streamAdmitted(req: NormalizedRequest, opts: ProviderCallOptions): AsyncGenerator<NormalizedStreamEvent> {
    const limits = resolveTimeouts(this.cfg.timeoutMs, opts.timeouts);
    const idle = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const arm = (phase: TimeoutPhase, ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new UpstreamTimeout(phase, ms)), ms);
    };
    const signal = AbortSignal.any([opts.signal, idle.signal]);
    let status: number | null = null;
    // A per-model firstByteMs is one deadline for the response headers and the first body
    // chunk. Without one, the headers and the first chunk each get the default limit, as
    // before. After the first chunk, the idle limit runs only around each upstream read; a
    // client that stops reading is bounded by the route's SseWriter stall limit instead.
    arm("first_byte", limits.firstByteMs);
    try {
      const res = await this.post(req, true, signal);
      status = res.status;
      if (!res.body) {
        throw new ProviderError({ kind: "bad_response", providerId: this.id, upstreamStatus: status, message: "Upstream stream had no body." });
      }
      if (opts.timeouts?.firstByteMs === undefined) arm("first_byte", limits.firstByteMs);

      const parser = new SseParser();
      const decoder = new TextDecoder();
      let usage: TokenUsage | null = null;
      let sawDone = false;
      let sawFinish = false;
      const reader = res.body.getReader();

      const handle = (data: string): NormalizedStreamEvent[] => {
        if (data.trim() === "[DONE]") {
          sawDone = true;
          return [];
        }
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          throw new ProviderError({ kind: "bad_response", providerId: this.id, upstreamStatus: status, message: "Upstream sent a malformed stream chunk." });
        }
        const chunk = parseWireChunk(json);
        if (!chunk) {
          throw new ProviderError({ kind: "bad_response", providerId: this.id, upstreamStatus: status, message: "Upstream sent a stream chunk with an unexpected shape." });
        }
        if (chunk.error !== undefined && chunk.error !== null) {
          const msg = extractUpstreamMessage(JSON.stringify({ error: chunk.error }));
          throw new ProviderError({
            kind: "unavailable",
            providerId: this.id,
            upstreamStatus: status,
            message: msg ? `Upstream stream error: ${sanitizeUpstreamText(msg)}` : "Upstream reported an error mid-stream.",
          });
        }
        const out: NormalizedStreamEvent[] = [];
        for (const [pos, choice] of (chunk.choices ?? []).entries()) {
          const ci = choice.index ?? pos;
          const delta = choice.delta;
          if (delta?.reasoning_content) out.push({ type: "reasoning_delta", choiceIndex: ci, text: delta.reasoning_content });
          if (delta?.content) out.push({ type: "content_delta", choiceIndex: ci, text: delta.content });
          for (const [tpos, tc] of (delta?.tool_calls ?? []).entries()) {
            const ev: NormalizedStreamEvent = { type: "tool_call_delta", choiceIndex: ci, index: tc.index ?? tpos };
            if (tc.id) ev.id = tc.id;
            if (tc.function?.name) ev.name = tc.function.name;
            if (tc.function?.arguments) ev.argumentsDelta = tc.function.arguments;
            out.push(ev);
          }
          if (choice.finish_reason) {
            sawFinish = true;
            out.push({ type: "finish", choiceIndex: ci, finishReason: normalizeFinishReason(choice.finish_reason) });
          }
        }
        const u = normalizeUsage(chunk.usage);
        if (u.source === "provider") usage = u;
        return out;
      };

      try {
        // "start" is held back until the first body chunk arrives: the caller commits the
        // response to the client on the first event, so a first-byte timeout (late headers
        // or headers but no body) must happen before it, while fallback is still possible.
        //
        // Timers run only while waiting on the upstream (reader.read()), never while this
        // generator is suspended in a yield: the consumer may be waiting on a slow client
        // (socket backpressure), and that time must not count as an upstream stall.
        let firstRead: Awaited<ReturnType<typeof reader.read>> | undefined = await reader.read();
        clearTimeout(timer);
        yield { type: "start", upstreamStatus: res.status };
        while (!sawDone) {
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
            if (sawDone) break;
          }
        }
        if (!sawDone) for (const ev of parser.end()) yield* handle(ev.data);
      } finally {
        // Release the upstream connection if we stop early (done, error or consumer return).
        reader.cancel().catch(() => {});
      }

      if (!sawDone && !sawFinish) {
        throw new ProviderError({ kind: "network", providerId: this.id, upstreamStatus: status, message: "The upstream stream ended unexpectedly." });
      }
      if (usage) yield { type: "usage", usage };
    } catch (err) {
      throw this.mapThrown(err, opts.signal, idle.signal, status);
    } finally {
      clearTimeout(timer);
    }
  }

  async healthCheck(signal?: AbortSignal): Promise<ProviderHealth> {
    const started = Date.now();
    const timeout = AbortSignal.timeout(Math.min(this.cfg.timeoutMs, 10_000));
    try {
      const res = await this.fetchImpl(`${this.cfg.baseUrl}/models`, {
        method: "GET",
        headers: this.headers(),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      await res.body?.cancel().catch(() => {});
      const latencyMs = Date.now() - started;
      const checkedAt = new Date().toISOString();
      if (res.ok) return { status: "healthy", latencyMs, checkedAt };
      if (res.status === 401 || res.status === 403) return { status: "down", latencyMs, checkedAt, message: "credentials rejected" };
      if (res.status === 429) return { status: "degraded", latencyMs, checkedAt, message: "rate limited" };
      return { status: res.status >= 500 ? "down" : "degraded", latencyMs, checkedAt, message: `upstream status ${res.status}` };
    } catch {
      return { status: "down", checkedAt: new Date().toISOString(), message: "unreachable or timed out" };
    }
  }

  // ---- internals -------------------------------------------------------------------

  private async post(req: NormalizedRequest, stream: boolean, signal: AbortSignal): Promise<Response> {
    const res = await this.fetchImpl(`${this.cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { ...this.headers(), ...(stream ? { accept: "text/event-stream" } : {}) },
      body: JSON.stringify(this.buildBody(req, stream)),
      signal,
    });
    if (!res.ok) throw await this.errorFromResponse(res, req);
    return res;
  }

  protected async errorFromResponse(res: Response, req: NormalizedRequest): Promise<ProviderError> {
    let body = "";
    try {
      body = (await res.text()).slice(0, 8_192);
    } catch {
      // ignore unreadable bodies
    }
    const upstreamMsg = extractUpstreamMessage(body);
    const kind = this.classifyStatus(res.status);
    const base = { providerId: this.id, upstreamStatus: res.status, retryAfterSeconds: retryAfterSeconds(res.headers) };
    if (kind === "rate_limit") {
      // A per-model limit holds only that model; the provider's other models keep running.
      this.limiter?.noteRateLimited(base.retryAfterSeconds, this.cfg.rateLimitScope === "model" ? req.providerModelId : undefined);
      return new ProviderError({ ...base, kind, rateLimitScope: this.cfg.rateLimitScope });
    }
    switch (kind) {
      case "invalid_request":
        // Upstream validation messages describe the client's request (e.g. context
        // length) and are useful to clients; they are sanitized and truncated.
        return new ProviderError({
          ...base,
          kind,
          message: upstreamMsg
            ? `The upstream provider rejected the request: ${sanitizeUpstreamText(upstreamMsg)}`
            : undefined,
        });
      case "model_not_found":
        return new ProviderError({
          ...base,
          kind,
          message: `The upstream provider does not recognize the configured model '${req.providerModelId}'.`,
        });
      default:
        return new ProviderError({ ...base, kind });
    }
  }

  protected classifyStatus(status: number): ProviderErrorKind {
    if (status === 401 || status === 403) return "auth";
    if (status === 429) return "rate_limit";
    if (status === 408 || status === 504) return "timeout";
    if (status === 404) return "model_not_found";
    if (status === 400 || status === 409 || status === 413 || status === 422) return "invalid_request";
    if (status >= 500) return "unavailable";
    return "bad_response";
  }

  /** Map anything thrown during a call into a ProviderError. */
  protected mapThrown(
    err: unknown,
    clientSignal: AbortSignal,
    timeoutSignal: AbortSignal,
    upstreamStatus: number | null,
    badResponseMessage?: string,
  ): ProviderError {
    if (err instanceof ProviderError) return err;
    if (clientSignal.aborted) {
      return new ProviderError({ kind: "cancelled", providerId: this.id, upstreamStatus, cause: err });
    }
    if (timeoutSignal.aborted) {
      const reason: unknown = timeoutSignal.reason;
      const message = reason instanceof UpstreamTimeout ? `${TIMEOUT_MESSAGES[reason.phase]} ${formatLimit(reason.limitMs)}.` : undefined;
      return new ProviderError({ kind: "timeout", providerId: this.id, upstreamStatus, cause: err, ...(message ? { message } : {}) });
    }
    if (badResponseMessage) {
      return new ProviderError({ kind: "bad_response", providerId: this.id, upstreamStatus, message: badResponseMessage, cause: err });
    }
    return new ProviderError({ kind: "network", providerId: this.id, upstreamStatus, cause: err });
  }
}
