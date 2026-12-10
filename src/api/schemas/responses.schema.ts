import { z } from "zod";
import type { ChatMessage, ContentPart, ModelParameters, ResponseFormat, ToolCall, ToolChoice, ToolDefinition } from "../../core/inference/inference.types.js";
import { invalidRequest, unsupportedParameter } from "../../utils/errors.js";
import { routingControlsSchema } from "./chat-completion.schema.js";

/**
 * OpenAI Responses API request (POST /v1/responses), mapped onto the normalized request.
 * Routy keeps no conversation state, so everything that needs a stored response is rejected:
 * previous_response_id, store: true, conversation and item_reference inputs. Built-in tools
 * (web search, file search, computer use, code interpreter, ...) are rejected too: Routy only
 * passes function tools to the model. Hints with no Chat Completions equivalent are accepted
 * and not forwarded (documented in docs/API.md): reasoning, include (reasoning.*),
 * prompt_cache_key, stream_options, service_tier auto/default.
 */

const inputText = z.object({ type: z.literal("input_text"), text: z.string() });
const inputImage = z.object({
  type: z.literal("input_image"),
  image_url: z.string().min(1).optional(),
  file_id: z.string().optional(),
  detail: z.enum(["auto", "low", "high"]).optional(),
});
const outputText = z.object({ type: z.literal("output_text"), text: z.string(), annotations: z.array(z.unknown()).optional() }).passthrough();
const refusal = z.object({ type: z.literal("refusal"), refusal: z.string() });
const messagePart = z.discriminatedUnion("type", [inputText, inputImage, outputText, refusal]);

const messageItem = z.object({
  type: z.literal("message").optional(),
  id: z.string().optional(),
  status: z.string().optional(),
  role: z.enum(["user", "assistant", "system", "developer"]),
  content: z.union([z.string(), z.array(messagePart)]),
});
const functionCallItem = z.object({
  type: z.literal("function_call"),
  id: z.string().optional(),
  status: z.string().optional(),
  call_id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
});
const functionCallOutputItem = z.object({
  type: z.literal("function_call_output"),
  id: z.string().optional(),
  status: z.string().optional(),
  call_id: z.string().min(1),
  output: z.union([z.string(), z.array(z.union([inputText, inputImage]))]),
});
const reasoningItem = z.object({ type: z.literal("reasoning") }).passthrough();
const inputItem = z.union([functionCallItem, functionCallOutputItem, reasoningItem, messageItem]);

const functionTool = z.object({
  type: z.literal("function"),
  name: z.string().regex(/^[A-Za-z0-9_\-]{1,64}$/, "tool names must match ^[A-Za-z0-9_-]{1,64}$"),
  description: z.string().nullish(),
  parameters: z.record(z.string(), z.unknown()).nullish(),
  strict: z.boolean().nullish(),
});

const toolChoice = z.union([z.enum(["none", "auto", "required"]), z.object({ type: z.literal("function"), name: z.string().min(1) })]);

const format = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text") }),
  z.object({ type: z.literal("json_object") }),
  z.object({
    type: z.literal("json_schema"),
    name: z.string().min(1),
    description: z.string().optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().nullish(),
  }),
]);

export const responsesRequestSchema = z.object({
  model: z.string().min(1),
  input: z.union([z.string(), z.array(inputItem).min(1)]),
  instructions: z.string().nullish(),
  tools: z.array(functionTool).max(128).optional(),
  tool_choice: toolChoice.optional(),
  parallel_tool_calls: z.boolean().nullish(),
  max_output_tokens: z.number().int().positive().nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  top_p: z.number().gt(0).max(1).nullish(),
  stream: z.boolean().nullish(),
  stream_options: z.object({}).passthrough().nullish(),
  text: z.object({ format: format.optional(), verbosity: z.enum(["low", "medium", "high"]).nullish() }).nullish(),
  reasoning: z.object({}).passthrough().nullish(),
  include: z.array(z.string()).nullish(),
  store: z.boolean().nullish(),
  metadata: z.record(z.string(), z.string().max(512)).nullish(),
  user: z.string().max(256).optional(),
  safety_identifier: z.string().max(256).optional(),
  prompt_cache_key: z.string().max(1024).optional(),
  service_tier: z.enum(["auto", "default"]).nullish(),
  truncation: z.literal("disabled").nullish(),
  /** Routy-specific routing controls (send with the SDK's extra body). Never sent upstream. */
  routing: routingControlsSchema.optional(),
});

export type ResponsesRequest = z.infer<typeof responsesRequestSchema>;

const UNSUPPORTED: Record<string, string> = {
  previous_response_id: "Routy does not store responses: send the whole conversation in 'input' instead",
  conversation: "Routy does not store conversations: send the whole conversation in 'input' instead",
  prompt: "stored prompt templates are not supported",
  background: "background responses are not supported",
  top_logprobs: "log probabilities are not available through Routy",
  max_tool_calls: "max_tool_calls is not supported",
};

function rejectUnsupported(body: Record<string, unknown>): void {
  const known = new Set(Object.keys(responsesRequestSchema.shape));
  for (const [key, value] of Object.entries(body)) {
    if (known.has(key)) continue;
    if (key in UNSUPPORTED) {
      if (value === null || value === undefined || value === false) continue;
      throw unsupportedParameter(key, UNSUPPORTED[key]);
    }
    throw unsupportedParameter(key, "unknown parameter");
  }
  if (body["store"] === true) throw unsupportedParameter("store", "Routy does not store responses: send store: false (or leave it out)");
  if (body["truncation"] === "auto") throw unsupportedParameter("truncation", "automatic truncation is not supported");
  const tools = body["tools"];
  if (Array.isArray(tools)) {
    tools.forEach((t, i) => {
      const type = (t as { type?: unknown } | null)?.type;
      if (type !== "function") throw unsupportedParameter(`tools.${i}`, `built-in tool '${String(type)}' is not supported: Routy only passes function tools to the model`);
    });
  }
  const tc = body["tool_choice"];
  if (tc !== null && typeof tc === "object" && (tc as { type?: unknown }).type !== "function") {
    throw unsupportedParameter("tool_choice", `tool_choice type '${String((tc as { type?: unknown }).type)}' is not supported`);
  }
  const include = body["include"];
  if (Array.isArray(include)) {
    for (const v of include) if (typeof v !== "string" || !v.startsWith("reasoning.")) throw unsupportedParameter("include", `include '${String(v)}' is not supported`);
  }
  const input = body["input"];
  if (Array.isArray(input)) {
    input.forEach((item, i) => {
      const type = (item as { type?: unknown } | null)?.type;
      if (type === undefined || ["message", "function_call", "function_call_output", "reasoning"].includes(type as string)) {
        const content = (item as { content?: unknown }).content;
        if (Array.isArray(content)) {
          content.forEach((p, j) => {
            const pt = (p as { type?: unknown } | null)?.type;
            if (!["input_text", "input_image", "output_text", "refusal"].includes(pt as string)) {
              throw unsupportedParameter(`input.${i}.content.${j}`, `content type '${String(pt)}' is not supported`);
            }
          });
        }
        return;
      }
      if (type === "item_reference") throw unsupportedParameter(`input.${i}`, "Routy does not store responses, so items cannot be referenced: send them in full");
      throw unsupportedParameter(`input.${i}`, `input item type '${String(type)}' is not supported`);
    });
  }
}

export function parseResponsesRequest(body: unknown): ResponsesRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalidRequest("Request body must be a JSON object.");
  rejectUnsupported(body as Record<string, unknown>);
  const r = responsesRequestSchema.safeParse(body);
  if (!r.success) {
    const issue = r.error.issues[0]!;
    const path = issue.path.map(String).join(".");
    throw invalidRequest(`Invalid request: ${path ? `'${path}' ` : ""}${issue.message}`, path || null);
  }
  const req = r.data;
  if (typeof req.tool_choice === "object" && !req.tools?.some((t) => t.name === (req.tool_choice as { name: string }).name)) {
    throw invalidRequest(`tool_choice names function '${req.tool_choice.name}', which is not in 'tools'.`, "tool_choice");
  }
  if ((req.tool_choice === "required" || typeof req.tool_choice === "object") && !req.tools?.length) {
    throw invalidRequest("tool_choice requires 'tools' to be provided.", "tool_choice");
  }
  for (const [i, item] of (Array.isArray(req.input) ? req.input : []).entries()) {
    if ("content" in item && item.role !== "assistant" && Array.isArray(item.content) && item.content.some((p) => p.type === "input_image" && !p.image_url)) {
      throw unsupportedParameter(`input.${i}.content`, "images must be sent as image_url (file_id needs stored files)");
    }
  }
  return req;
}

// ---- Mapping to normalized types --------------------------------------------------

type MessagePart = z.infer<typeof messagePart>;

function partsToContent(parts: MessagePart[] | Array<z.infer<typeof inputText> | z.infer<typeof inputImage>>): string | ContentPart[] {
  const mapped: ContentPart[] = parts.map((p) => {
    switch (p.type) {
      case "input_text":
      case "output_text":
        return { type: "text", text: p.text };
      case "refusal":
        return { type: "text", text: p.refusal };
      case "input_image":
        return { type: "image_url", imageUrl: { url: p.image_url!, ...(p.detail ? { detail: p.detail } : {}) } };
    }
  });
  return mapped.every((p) => p.type === "text") ? mapped.map((p) => (p as { text: string }).text).join("") : mapped;
}

/**
 * Items -> chat messages. An assistant message and the function calls that follow it are one
 * assistant turn; reasoning items are dropped (reasoning is never forwarded upstream).
 */
export function toNormalizedResponsesMessages(req: ResponsesRequest): ChatMessage[] {
  const out: ChatMessage[] = [];
  if (req.instructions) out.push({ role: "system", content: req.instructions });
  if (typeof req.input === "string") {
    out.push({ role: "user", content: req.input });
    return out;
  }
  let pending: { text: string; toolCalls: ToolCall[] } | null = null;
  const flush = () => {
    if (pending && (pending.text || pending.toolCalls.length)) {
      out.push({ role: "assistant", content: pending.text || null, ...(pending.toolCalls.length ? { toolCalls: pending.toolCalls } : {}) });
    }
    pending = null;
  };
  const issued = new Set<string>();
  req.input.forEach((item, i) => {
    if (item.type === "reasoning") return;
    if (item.type === "function_call") {
      pending ??= { text: "", toolCalls: [] };
      pending.toolCalls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } });
      issued.add(item.call_id);
      return;
    }
    if (item.type === "function_call_output") {
      flush();
      if (!issued.has(item.call_id)) throw invalidRequest(`input[${i}] is the output of unknown call_id '${item.call_id}'.`, `input.${i}.call_id`);
      out.push({ role: "tool", toolCallId: item.call_id, content: typeof item.output === "string" ? item.output : partsToContent(item.output) });
      return;
    }
    const content = typeof item.content === "string" ? item.content : partsToContent(item.content);
    if (item.role === "assistant") {
      if (pending?.toolCalls.length) flush();
      pending ??= { text: "", toolCalls: [] };
      pending.text += typeof content === "string" ? content : content.map((p) => (p.type === "text" ? p.text : "")).join("");
      return;
    }
    flush();
    out.push(item.role === "user" ? { role: "user", content } : { role: "system", content });
  });
  flush();
  return out;
}

export function toResponsesModelParameters(req: ResponsesRequest): ModelParameters {
  const p: ModelParameters = {};
  if (req.temperature != null) p.temperature = req.temperature;
  if (req.top_p != null) p.topP = req.top_p;
  if (req.max_output_tokens != null) p.maxTokens = req.max_output_tokens;
  if (req.parallel_tool_calls != null) p.parallelToolCalls = req.parallel_tool_calls;
  const f = req.text?.format;
  if (f) {
    const rf: ResponseFormat =
      f.type === "json_schema"
        ? {
            type: "json_schema",
            jsonSchema: {
              name: f.name,
              ...(f.description !== undefined ? { description: f.description } : {}),
              ...(f.schema !== undefined ? { schema: f.schema } : {}),
              ...(f.strict != null ? { strict: f.strict } : {}),
            },
          }
        : { type: f.type };
    p.responseFormat = rf;
  }
  return p;
}

export function toResponsesToolDefinitions(req: ResponsesRequest): ToolDefinition[] | undefined {
  if (!req.tools?.length) return undefined;
  return req.tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      ...(t.description != null ? { description: t.description } : {}),
      ...(t.parameters != null ? { parameters: t.parameters } : {}),
      ...(t.strict != null ? { strict: t.strict } : {}),
    },
  }));
}

export function toResponsesToolChoice(req: ResponsesRequest): ToolChoice | undefined {
  const tc = req.tool_choice;
  if (tc === undefined) return undefined;
  return typeof tc === "string" ? tc : { type: "function", function: { name: tc.name } };
}
