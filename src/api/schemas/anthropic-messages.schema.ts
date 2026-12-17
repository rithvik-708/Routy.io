import { z } from "zod";
import type { AnthropicNativeContent, ChatMessage, ContentPart, ModelParameters, ToolChoice, ToolDefinition } from "../../core/inference/inference.types.js";
import { invalidRequest, unsupportedParameter } from "../../utils/errors.js";
import { routingControlsSchema } from "./chat-completion.schema.js";

/**
 * Anthropic Messages API request (POST /v1/messages), mapped onto the normalized request. A field
 * is accepted only when it maps onto Chat Completions, or is a hint that is safe to drop for a
 * Chat Completions upstream (documented in docs/API.md). The validated blocks are also kept as
 * they came (#136): an Anthropic upstream ("kind": "anthropic") receives them unchanged.
 * - `cache_control` on any block: kept for an Anthropic upstream; dropped for any other (a caching
 *   hint; those upstreams cache on their own);
 * - `document` blocks (PDF, text): only served by a model with the `documents` capability on an
 *   Anthropic provider; routing picks only such models, and an explicit other model is a 400;
 * - `thinking`: accepted; the upstream model's own reasoning is returned as thinking blocks when
 *   it is enabled, and dropped otherwise. Routy cannot set a reasoning budget upstream;
 * - thinking / redacted_thinking blocks sent back in history: dropped (reasoning is never
 *   forwarded upstream, as with reasoning_content on Chat Completions);
 * - `top_k`, server tools (web search, code execution, computer use, bash, text editor, ...),
 *   search results, containers and MCP servers: rejected (400 unsupported_parameter).
 */

const cacheControl = z.object({ type: z.string() }).passthrough().optional();
const textBlock = z.object({ type: z.literal("text"), text: z.string(), cache_control: cacheControl, citations: z.unknown().optional() });
const imageBlock = z.object({
  type: z.literal("image"),
  source: z.discriminatedUnion("type", [
    z.object({ type: z.literal("base64"), media_type: z.string().min(1), data: z.string().min(1) }),
    z.object({ type: z.literal("url"), url: z.string().min(1) }),
  ]),
  cache_control: cacheControl,
});
const toolUseBlock = z.object({
  type: z.literal("tool_use"),
  id: z.string().min(1),
  name: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  cache_control: cacheControl,
});
const toolResultBlock = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string().min(1),
  content: z.union([z.string(), z.array(z.union([textBlock, imageBlock]))]).optional(),
  is_error: z.boolean().optional(),
  cache_control: cacheControl,
});
/** Anthropic document block. Its source is passed through as sent; Anthropic validates it. */
const documentBlock = z
  .object({
    type: z.literal("document"),
    source: z.looseObject({ type: z.string().min(1) }),
    title: z.string().nullish(),
    context: z.string().nullish(),
    /** Citations are not returned to the client yet, so asking for them is refused rather than silently ignored. */
    citations: z
      .object({ enabled: z.literal(false, "citations are not supported yet: Routy does not return citation blocks") })
      .strict()
      .nullish(),
    cache_control: cacheControl,
  })
  .strict();
const thinkingBlock = z.object({ type: z.literal("thinking"), thinking: z.string(), signature: z.string().optional() });
const redactedThinkingBlock = z.object({ type: z.literal("redacted_thinking"), data: z.string() });
const block = z.discriminatedUnion("type", [textBlock, imageBlock, documentBlock, toolUseBlock, toolResultBlock, thinkingBlock, redactedThinkingBlock]);

const message = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(block)]),
});

const customTool = z.object({
  type: z.literal("custom").optional(),
  name: z.string().regex(/^[A-Za-z0-9_\-]{1,64}$/, "tool names must match ^[A-Za-z0-9_-]{1,64}$"),
  description: z.string().optional(),
  input_schema: z.record(z.string(), z.unknown()),
  cache_control: cacheControl,
});

const toolChoice = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auto"), disable_parallel_tool_use: z.boolean().optional() }),
  z.object({ type: z.literal("any"), disable_parallel_tool_use: z.boolean().optional() }),
  z.object({ type: z.literal("tool"), name: z.string().min(1), disable_parallel_tool_use: z.boolean().optional() }),
  z.object({ type: z.literal("none") }),
]);

export const anthropicMessagesRequestSchema = z.object({
  model: z.string().min(1),
  max_tokens: z.number().int().positive(),
  messages: z.array(message).min(1),
  system: z.union([z.string(), z.array(textBlock)]).optional(),
  stop_sequences: z.array(z.string().min(1)).max(4).optional(),
  temperature: z.number().min(0).max(1).optional(),
  top_p: z.number().gt(0).max(1).optional(),
  stream: z.boolean().optional(),
  tools: z.array(customTool).max(128).optional(),
  tool_choice: toolChoice.optional(),
  metadata: z.object({ user_id: z.string().max(256).nullish() }).strict().optional(),
  thinking: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("enabled"), budget_tokens: z.number().int().positive() }),
      z.object({ type: z.literal("disabled") }),
      z.object({ type: z.literal("adaptive") }),
    ])
    .optional(),
  service_tier: z.enum(["auto", "standard_only"]).optional(),
  /** Routy-specific routing controls (send with the SDK's extra body). Never sent upstream. */
  routing: routingControlsSchema.optional(),
});

/** count_tokens takes the same request without max_tokens or stream. */
export const anthropicCountTokensSchema = anthropicMessagesRequestSchema.omit({ max_tokens: true, stream: true, service_tier: true, metadata: true }).extend({
  max_tokens: z.number().int().positive().optional(),
});

export type AnthropicMessagesRequest = z.infer<typeof anthropicMessagesRequestSchema>;

const UNSUPPORTED: Record<string, string> = {
  top_k: "top_k is not forwarded: Routy's upstreams use the Chat Completions API, which has no top_k",
  container: "containers (code execution) are not supported",
  mcp_servers: "MCP servers are not supported",
  context_management: "server-side context management is not supported",
};

const SERVER_TOOL = /^(?:web_search|web_fetch|code_execution|computer|bash|text_editor|memory|tool_search|str_replace)/;

function checkKeys(body: object, schema: z.ZodObject): void {
  const known = new Set(Object.keys(schema.shape));
  for (const [key, value] of Object.entries(body)) {
    if (known.has(key)) continue;
    if (key in UNSUPPORTED) {
      if (value === null || value === undefined) continue;
      throw unsupportedParameter(key, UNSUPPORTED[key]);
    }
    throw unsupportedParameter(key, "unknown parameter");
  }
  const tools = (body as { tools?: unknown }).tools;
  if (Array.isArray(tools)) {
    tools.forEach((t, i) => {
      const type = (t as { type?: unknown } | null)?.type;
      if (typeof type === "string" && type !== "custom" && SERVER_TOOL.test(type)) {
        throw unsupportedParameter(`tools.${i}`, `server tool '${type}' is not supported: Routy only passes client (custom) tools to the model`);
      }
    });
  }
  const messages = (body as { messages?: unknown }).messages;
  if (Array.isArray(messages)) {
    messages.forEach((m, i) => {
      const content = (m as { content?: unknown } | null)?.content;
      if (!Array.isArray(content)) return;
      content.forEach((b, j) => {
        const type = (b as { type?: unknown } | null)?.type;
        if (typeof type === "string" && !["text", "image", "document", "tool_use", "tool_result", "thinking", "redacted_thinking"].includes(type)) {
          throw unsupportedParameter(`messages.${i}.content.${j}`, `content block type '${type}' is not supported`);
        }
      });
    });
  }
}

function zodError(err: z.ZodError) {
  const issue = err.issues[0]!;
  const path = issue.path.map(String).join(".");
  return invalidRequest(`Invalid request: ${path ? `'${path}' ` : ""}${issue.message}`, path || null);
}

export function parseAnthropicMessagesRequest(body: unknown): AnthropicMessagesRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalidRequest("Request body must be a JSON object.");
  checkKeys(body, anthropicMessagesRequestSchema);
  const r = anthropicMessagesRequestSchema.safeParse(body);
  if (!r.success) throw zodError(r.error);
  validate(r.data);
  return r.data;
}

export function parseAnthropicCountTokensRequest(body: unknown): z.infer<typeof anthropicCountTokensSchema> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalidRequest("Request body must be a JSON object.");
  checkKeys(body, anthropicCountTokensSchema);
  const r = anthropicCountTokensSchema.safeParse(body);
  if (!r.success) throw zodError(r.error);
  validate(r.data);
  return r.data;
}

function validate(req: Pick<AnthropicMessagesRequest, "messages" | "tools" | "tool_choice">): void {
  if (req.messages[0]!.role !== "user") throw invalidRequest("The first message must use the 'user' role.", "messages.0.role");
  const tc = req.tool_choice;
  if (tc?.type === "tool" && !req.tools?.some((t) => t.name === tc.name)) {
    throw invalidRequest(`tool_choice names tool '${tc.name}', which is not in 'tools'.`, "tool_choice");
  }
  if ((req.tool_choice?.type === "any" || req.tool_choice?.type === "tool") && !req.tools?.length) {
    throw invalidRequest("tool_choice requires 'tools' to be provided.", "tool_choice");
  }
  // Every tool_result must answer a tool_use from an earlier assistant turn.
  const issued = new Set<string>();
  req.messages.forEach((m, i) => {
    if (typeof m.content === "string") return;
    for (const b of m.content) {
      if (b.type === "document" && m.role !== "user") throw invalidRequest(`messages[${i}]: document blocks belong to user messages.`, `messages.${i}.content`);
      if (b.type === "tool_use") {
        if (m.role !== "assistant") throw invalidRequest(`messages[${i}]: tool_use blocks belong to assistant messages.`, `messages.${i}.content`);
        issued.add(b.id);
      }
      if (b.type === "tool_result") {
        if (m.role !== "user") throw invalidRequest(`messages[${i}]: tool_result blocks belong to user messages.`, `messages.${i}.content`);
        if (!issued.has(b.tool_use_id)) {
          throw invalidRequest(`messages[${i}] has a tool_result for unknown tool_use_id '${b.tool_use_id}'.`, `messages.${i}.content`);
        }
      }
    }
  });
}

// ---- Mapping to normalized types --------------------------------------------------

type Block = z.infer<typeof block>;
type TextOrImage = z.infer<typeof textBlock> | z.infer<typeof imageBlock>;

function toPart(b: TextOrImage): ContentPart {
  if (b.type === "text") return { type: "text", text: b.text };
  const url = b.source.type === "base64" ? `data:${b.source.media_type};base64,${b.source.data}` : b.source.url;
  return { type: "image_url", imageUrl: { url } };
}

function partsToContent(parts: ContentPart[]): string | ContentPart[] {
  return parts.every((p) => p.type === "text") ? parts.map((p) => (p as { text: string }).text).join("\n") : parts;
}

function toolResultText(b: z.infer<typeof toolResultBlock>): string | ContentPart[] {
  const content = b.content === undefined ? "" : typeof b.content === "string" ? b.content : partsToContent(b.content.map(toPart));
  if (!b.is_error) return content;
  // Chat Completions has no error flag on tool results: say it in the text.
  return typeof content === "string" ? `Error: ${content}` : [{ type: "text", text: "Error:" }, ...content];
}

export function toNormalizedAnthropicMessages(req: Pick<AnthropicMessagesRequest, "system" | "messages">): ChatMessage[] {
  const out: ChatMessage[] = [];
  if (req.system !== undefined) {
    const text = typeof req.system === "string" ? req.system : req.system.map((b) => b.text).join("\n");
    if (text) out.push({ role: "system", content: text });
  }
  for (const m of req.messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks: Block[] = m.content;
    if (m.role === "assistant") {
      const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const toolCalls = blocks.flatMap((b) =>
        b.type === "tool_use" ? [{ id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input) } }] : [],
      );
      if (!text && toolCalls.length === 0) continue; // only thinking blocks: nothing to forward
      out.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { toolCalls } : {}) });
      continue;
    }
    // A user turn: tool results become tool messages (in order), the rest one user message after them.
    const rest: ContentPart[] = [];
    for (const b of blocks) {
      if (b.type === "tool_result") out.push({ role: "tool", toolCallId: b.tool_use_id, content: toolResultText(b) });
      else if (b.type === "text" || b.type === "image") rest.push(toPart(b));
      // Routing and token estimates see a marker (plus a text document's own text, so it is sized);
      // the document itself only travels in anthropicNative. A PDF's pages are not counted.
      else if (b.type === "document") {
        const data = b.source["type"] === "text" && typeof b.source["data"] === "string" ? `\n${b.source["data"]}` : "";
        rest.push({ type: "text", text: `[document${b.title ? `: ${b.title}` : ""}]${data}` });
      }
    }
    if (rest.length > 0) out.push({ role: "user", content: partsToContent(rest) });
  }
  return out;
}

export function toAnthropicModelParameters(req: AnthropicMessagesRequest): ModelParameters {
  const p: ModelParameters = { maxTokens: req.max_tokens };
  if (req.temperature !== undefined) p.temperature = req.temperature;
  if (req.top_p !== undefined) p.topP = req.top_p;
  if (req.stop_sequences?.length) p.stop = req.stop_sequences;
  const tc = req.tool_choice;
  if (tc && tc.type !== "none" && tc.disable_parallel_tool_use) p.parallelToolCalls = false;
  return p;
}

export function toAnthropicToolDefinitions(req: Pick<AnthropicMessagesRequest, "tools">): ToolDefinition[] | undefined {
  if (!req.tools?.length) return undefined;
  return req.tools.map((t) => ({
    type: "function",
    function: { name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), parameters: t.input_schema },
  }));
}

export function toAnthropicToolChoice(req: Pick<AnthropicMessagesRequest, "tool_choice">): ToolChoice | undefined {
  const tc = req.tool_choice;
  if (!tc) return undefined;
  switch (tc.type) {
    case "auto":
      return "auto";
    case "any":
      return "required";
    case "none":
      return "none";
    case "tool":
      return { type: "function", function: { name: tc.name } };
  }
}

/**
 * The request's own blocks for an Anthropic upstream (#136): system, messages and tools as
 * validated, `cache_control` and documents included. Thinking blocks are removed (reasoning is
 * never forwarded upstream), and an assistant turn left empty is dropped.
 */
export function toAnthropicNativeContent(req: Pick<AnthropicMessagesRequest, "system" | "messages" | "tools">): AnthropicNativeContent {
  let hasDocuments = false;
  const messages: AnthropicNativeContent["messages"] = [];
  for (const m of req.messages) {
    if (typeof m.content === "string") {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    const content = m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
    if (content.some((b) => b.type === "document")) hasDocuments = true;
    if (content.length === 0) continue;
    messages.push({ role: m.role, content: content as Record<string, unknown>[] });
  }
  return {
    ...(req.system !== undefined ? { system: req.system as string | Record<string, unknown>[] } : {}),
    messages,
    ...(req.tools?.length ? { tools: req.tools.map(({ type: _type, ...t }) => t as Record<string, unknown>) } : {}),
    hasDocuments,
    usesPromptCache: hasCacheControl(req.system) || hasCacheControl(req.tools) || messages.some((m) => hasCacheControl(m.content)),
  };
}

/** cache_control on any of these blocks (or on a block inside a tool result). */
function hasCacheControl(blocks: unknown): boolean {
  return Array.isArray(blocks) && blocks.some((b: { cache_control?: unknown; content?: unknown } | null) => (b?.cache_control !== undefined && b.cache_control !== null) || hasCacheControl(b?.content));
}
