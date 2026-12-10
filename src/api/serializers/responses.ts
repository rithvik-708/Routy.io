import type { FinishReason, NormalizedResponse, NormalizedStreamEvent, TokenUsage } from "../../core/inference/inference.types.js";
import type { SseFrame } from "../../core/streaming/sse.js";
import type { RoutyError } from "../../utils/errors.js";
import { newResponseItemId } from "../../utils/ids.js";
import type { ResponsesRequest } from "../schemas/responses.schema.js";

interface ResponseCtx {
  id: string;
  created: number;
  model: string;
  req: ResponsesRequest;
}

function responsesUsage(u: TokenUsage | null) {
  if (!u) return null;
  const input = u.inputTokens ?? 0;
  const output = u.outputTokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: u.cachedInputTokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: u.reasoningTokens ?? 0 },
    total_tokens: u.totalTokens ?? input + output,
  };
}

/** completed, or incomplete with a reason when the model stopped at the token limit or a filter. */
function statusOf(r: FinishReason | null): { status: "completed" | "incomplete"; incomplete_details: { reason: string } | null } {
  if (r === "length") return { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
  if (r === "content_filter") return { status: "incomplete", incomplete_details: { reason: "content_filter" } };
  return { status: "completed", incomplete_details: null };
}

/** The response object, with the request's echoed settings (store is always false). */
function responseObject(ctx: ResponseCtx, fields: { status: string; output: object[]; usage: ReturnType<typeof responsesUsage>; incomplete_details?: object | null; error?: object | null }) {
  const r = ctx.req;
  return {
    id: ctx.id,
    object: "response" as const,
    created_at: ctx.created,
    status: fields.status,
    error: fields.error ?? null,
    incomplete_details: fields.incomplete_details ?? null,
    instructions: r.instructions ?? null,
    max_output_tokens: r.max_output_tokens ?? null,
    model: ctx.model,
    output: fields.output,
    parallel_tool_calls: r.parallel_tool_calls ?? true,
    previous_response_id: null,
    reasoning: null,
    store: false,
    temperature: r.temperature ?? null,
    text: { format: r.text?.format ?? { type: "text" } },
    tool_choice: r.tool_choice ?? "auto",
    tools: r.tools ?? [],
    top_p: r.top_p ?? null,
    truncation: "disabled",
    usage: fields.usage,
    user: r.user ?? null,
    metadata: r.metadata ?? {},
  };
}

const messageItem = (id: string, text: string, status: string) => ({
  id,
  type: "message" as const,
  status,
  role: "assistant" as const,
  content: status === "in_progress" && text === "" ? [] : [{ type: "output_text" as const, text, annotations: [] }],
});
const functionCallItem = (id: string, callId: string, name: string, args: string, status: string) => ({
  id,
  type: "function_call" as const,
  status,
  call_id: callId,
  name,
  arguments: args,
});

export function toResponsesObject(res: NormalizedResponse, ctx: ResponseCtx) {
  const choice = res.choices[0];
  const msg = choice?.message;
  const output: object[] = [];
  const text = msg?.content == null ? "" : typeof msg.content === "string" ? msg.content : msg.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  if (text) output.push(messageItem(newResponseItemId("msg"), text, "completed"));
  for (const tc of msg?.toolCalls ?? []) output.push(functionCallItem(newResponseItemId("fc"), tc.id, tc.function.name, tc.function.arguments, "completed"));
  const st = statusOf(choice?.finishReason ?? null);
  return responseObject(ctx, { status: st.status, incomplete_details: st.incomplete_details, output, usage: responsesUsage(res.usage.source === "provider" ? res.usage : null) });
}

type OpenItem =
  | { kind: "message"; id: string; outputIndex: number; text: string }
  | { kind: "function_call"; id: string; outputIndex: number; toolIndex: number; callId: string; name: string; args: string };

/**
 * Normalized stream events -> Responses API SSE events (each with a sequence_number):
 * response.created, response.in_progress, then per output item response.output_item.added,
 * (message) response.content_part.added / response.output_text.delta / .done /
 * response.content_part.done, (function call) response.function_call_arguments.delta / .done,
 * response.output_item.done, and finally response.completed or response.incomplete. Reasoning is
 * not returned (no reasoning items). A failure after the stream started is an error event and
 * response.failed.
 */
export class ResponsesStreamEncoder {
  private seq = 0;
  private open: OpenItem | null = null;
  private readonly done: object[] = [];
  private finishReason: FinishReason | null = null;
  private usage: TokenUsage | null = null;

  constructor(private readonly ctx: ResponseCtx) {}

  private frame(type: string, body: Record<string, unknown>): SseFrame {
    return { event: type, data: { type, sequence_number: this.seq++, ...body } };
  }

  start(): SseFrame[] {
    const response = responseObject(this.ctx, { status: "in_progress", output: [], usage: null });
    return [this.frame("response.created", { response }), this.frame("response.in_progress", { response })];
  }

  private closeItem(): SseFrame[] {
    const it = this.open;
    if (!it) return [];
    this.open = null;
    if (it.kind === "message") {
      const part = { type: "output_text", text: it.text, annotations: [] };
      const item = messageItem(it.id, it.text, "completed");
      this.done.push(item);
      return [
        this.frame("response.output_text.done", { item_id: it.id, output_index: it.outputIndex, content_index: 0, text: it.text }),
        this.frame("response.content_part.done", { item_id: it.id, output_index: it.outputIndex, content_index: 0, part }),
        this.frame("response.output_item.done", { output_index: it.outputIndex, item }),
      ];
    }
    const item = functionCallItem(it.id, it.callId, it.name, it.args, "completed");
    this.done.push(item);
    return [
      this.frame("response.function_call_arguments.done", { item_id: it.id, output_index: it.outputIndex, arguments: it.args }),
      this.frame("response.output_item.done", { output_index: it.outputIndex, item }),
    ];
  }

  encode(ev: NormalizedStreamEvent): SseFrame[] {
    if ("choiceIndex" in ev && ev.choiceIndex !== 0) return [];
    switch (ev.type) {
      case "start":
      case "reasoning_delta":
        return [];
      case "content_delta": {
        if (!ev.text) return [];
        const frames: SseFrame[] = [];
        if (this.open?.kind !== "message") {
          frames.push(...this.closeItem());
          const it: OpenItem = { kind: "message", id: newResponseItemId("msg"), outputIndex: this.done.length, text: "" };
          this.open = it;
          frames.push(
            this.frame("response.output_item.added", { output_index: it.outputIndex, item: messageItem(it.id, "", "in_progress") }),
            this.frame("response.content_part.added", { item_id: it.id, output_index: it.outputIndex, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
          );
        }
        const it = this.open as Extract<OpenItem, { kind: "message" }>;
        it.text += ev.text;
        frames.push(this.frame("response.output_text.delta", { item_id: it.id, output_index: it.outputIndex, content_index: 0, delta: ev.text }));
        return frames;
      }
      case "tool_call_delta": {
        const frames: SseFrame[] = [];
        if (this.open?.kind !== "function_call" || this.open.toolIndex !== ev.index) {
          frames.push(...this.closeItem());
          const it: OpenItem = {
            kind: "function_call",
            id: newResponseItemId("fc"),
            outputIndex: this.done.length,
            toolIndex: ev.index,
            callId: ev.id ?? `call_${ev.index}`,
            name: ev.name ?? "",
            args: "",
          };
          this.open = it;
          frames.push(this.frame("response.output_item.added", { output_index: it.outputIndex, item: functionCallItem(it.id, it.callId, it.name, "", "in_progress") }));
        }
        const it = this.open as Extract<OpenItem, { kind: "function_call" }>;
        if (ev.argumentsDelta) {
          it.args += ev.argumentsDelta;
          frames.push(this.frame("response.function_call_arguments.delta", { item_id: it.id, output_index: it.outputIndex, delta: ev.argumentsDelta }));
        }
        return frames;
      }
      case "finish":
        this.finishReason = ev.finishReason;
        return this.closeItem();
      case "usage":
        this.usage = ev.usage.source === "provider" ? ev.usage : null;
        return [];
    }
  }

  finish(): SseFrame[] {
    const frames = this.closeItem();
    const st = statusOf(this.finishReason);
    const response = responseObject(this.ctx, { status: st.status, incomplete_details: st.incomplete_details, output: [...this.done], usage: responsesUsage(this.usage) });
    frames.push(this.frame(st.status === "completed" ? "response.completed" : "response.incomplete", { response }));
    return frames;
  }

  error(err: RoutyError): SseFrame[] {
    const error = { code: err.code, message: err.message };
    return [
      this.frame("error", { code: err.code, message: err.message, param: err.param }),
      this.frame("response.failed", { response: responseObject(this.ctx, { status: "failed", output: [...this.done], usage: responsesUsage(this.usage), error }) }),
    ];
  }
}
