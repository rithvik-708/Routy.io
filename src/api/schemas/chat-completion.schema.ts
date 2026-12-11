import { z } from "zod";
import type {
  ChatMessage,
  ContentPart,
  MessageContent,
  ModelParameters,
  ResponseFormat,
  ToolChoice,
  ToolDefinition,
} from "../../core/inference/inference.types.js";
import { invalidRequest, unsupportedParameter } from "../../utils/errors.js";

// ---- Content & messages ---------------------------------------------------------

const textPart = z.object({ type: z.literal("text"), text: z.string() });
const imagePart = z.object({
  type: z.literal("image_url"),
  image_url: z.object({ url: z.string().min(1), detail: z.enum(["auto", "low", "high"]).optional() }),
});
const contentPart = z.discriminatedUnion("type", [textPart, imagePart]);
const content = z.union([z.string(), z.array(contentPart).min(1)]);
const textOnlyContent = z.union([z.string(), z.array(textPart).min(1)]);

const toolCall = z.object({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.object({ name: z.string().min(1), arguments: z.string() }),
});

const systemMessage = z.object({ role: z.enum(["system", "developer"]), content: textOnlyContent, name: z.string().optional() });
const userMessage = z.object({ role: z.literal("user"), content, name: z.string().optional() });
const assistantMessage = z
  .object({
    role: z.literal("assistant"),
    content: textOnlyContent.nullish(),
    name: z.string().optional(),
    tool_calls: z.array(toolCall).optional(),
    // Some clients echo back reasoning text; accepted and not forwarded upstream.
    reasoning_content: z.string().nullish(),
  })
  .refine((m) => (m.content !== null && m.content !== undefined) || (m.tool_calls && m.tool_calls.length > 0), {
    message: "assistant messages must have content or tool_calls",
  });
const toolMessage = z.object({ role: z.literal("tool"), tool_call_id: z.string().min(1), content: textOnlyContent });

const message = z.discriminatedUnion("role", [systemMessage, userMessage, assistantMessage, toolMessage]);

// ---- Tools, formats -------------------------------------------------------------------

const toolDefinition = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().regex(/^[A-Za-z0-9_\-]{1,64}$/, "tool names must match ^[A-Za-z0-9_-]{1,64}$"),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().nullish(),
  }),
});

const toolChoice = z.union([
  z.enum(["none", "auto", "required"]),
  z.object({ type: z.literal("function"), function: z.object({ name: z.string().min(1) }) }),
]);

const responseFormat = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text") }),
  z.object({ type: z.literal("json_object") }),
  z.object({
    type: z.literal("json_schema"),
    json_schema: z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      schema: z.record(z.string(), z.unknown()).optional(),
      strict: z.boolean().nullish(),
    }),
  }),
]);

// ---- Routy routing controls (never forwarded to providers) ---------------------------

const idList = (max: number) => z.array(z.string().min(1).max(128)).max(max);

export const routingControlsSchema = z
  .object({
    mode: z.enum(["fixed", "intelligent", "shadow"]).optional(),
    strategy: z.enum(["balanced", "cheapest", "quality_first", "research"]).optional(),
    max_cost_usd: z.number().positive().optional(),
    max_latency_ms: z.number().int().positive().optional(),
    min_quality_score: z.number().min(0).max(1).optional(),
    preferred_providers: idList(16).optional(),
    excluded_providers: idList(16).optional(),
    excluded_models: idList(64).optional(),
    /**
     * Opt-in fallback for an explicit model: models (ids or aliases) to try, in order,
     * when the requested model fails before any response bytes. Never used unless sent.
     */
    fallback_models: idList(3).min(1).optional(),
    // Phase 3: session-aware routing.
    /** Explicit Routy session id (takes precedence over the X-Routy-Session-ID header). Validated by the session layer. */
    session_id: z.string().max(256).optional(),
    session_affinity: z.enum(["strict", "adaptive", "disabled"]).optional(),
    /** Non-sensitive labels for the session (max 8 keys, values <= 64 chars). */
    session_metadata: z
      .record(z.string().regex(/^[A-Za-z0-9_.-]{1,32}$/), z.string().max(64))
      .refine((r) => Object.keys(r).length <= 8, { message: "at most 8 keys" })
      .optional(),
  })
  .strict();

export type RoutingControls = z.infer<typeof routingControlsSchema>;

// ---- Request ---------------------------------------------------------------------------

/** OpenAI's documented `reasoning_effort` values. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;

export const chatCompletionRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(message).min(1),
  temperature: z.number().min(0).max(2).nullish(),
  top_p: z.number().gt(0).max(1).nullish(),
  max_tokens: z.number().int().positive().nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  stop: z.union([z.string().min(1), z.array(z.string().min(1)).max(4)]).nullish(),
  stream: z.boolean().nullish(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).nullish(),
  tools: z.array(toolDefinition).max(128).optional(),
  tool_choice: toolChoice.optional(),
  parallel_tool_calls: z.boolean().optional(),
  response_format: responseFormat.optional(),
  frequency_penalty: z.number().min(-2).max(2).nullish(),
  presence_penalty: z.number().min(-2).max(2).nullish(),
  seed: z.number().int().nullish(),
  user: z.string().max(256).optional(),
  n: z.number().int().nullish(),
  /**
   * Accepted and not forwarded (R-55), as /v1/responses does with `reasoning`: Routy cannot
   * set a reasoning budget upstream, so the routed model's own reasoning settings apply.
   * OpenCode sends it on its title request; rejecting it cost a 400 (or the title) per session.
   * The value is still checked, so a typo is reported instead of silently meaning nothing.
   */
  reasoning_effort: z.enum(REASONING_EFFORTS).nullish(),
  /** Routy-specific routing controls. Consumed by the gateway; never sent upstream. */
  routing: routingControlsSchema.optional(),
});

export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

const SUPPORTED_KEYS = new Set(Object.keys(chatCompletionRequestSchema.shape));

/** Parameters Routy deliberately does not support, with the reason given to clients. */
const UNSUPPORTED: Record<string, string> = {
  logprobs: "log probabilities are not available through Routy yet",
  top_logprobs: "log probabilities are not available through Routy yet",
  logit_bias: "logit bias is not supported by all providers and is not forwarded",
  audio: "audio output is not supported",
  modalities: "only text output is supported",
  prediction: "predicted outputs are not supported",
  functions: "the deprecated 'functions' API is not supported; use 'tools'",
  function_call: "the deprecated 'function_call' API is not supported; use 'tool_choice'",
  web_search_options: "built-in web search is not supported",
  service_tier: "service tiers are not supported",
  store: "stored completions are not supported",
  metadata: "stored-completion metadata is not supported",
};

/** Values of otherwise-unsupported parameters that are equivalent to "not set". */
function isNeutralValue(key: string, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  switch (key) {
    case "logprobs":
    case "store":
      return value === false;
    case "logit_bias":
    case "metadata":
      return typeof value === "object" && Object.keys(value as object).length === 0;
    case "modalities":
      return Array.isArray(value) && value.length === 1 && value[0] === "text";
    default:
      return false;
  }
}

/**
 * Validate a raw request body. Unknown or unsupported parameters are rejected
 * explicitly (400 unsupported_parameter) instead of being silently ignored.
 */
export function parseChatCompletionRequest(body: unknown): ChatCompletionRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw invalidRequest("Request body must be a JSON object.");
  }
  for (const [key, value] of Object.entries(body)) {
    if (SUPPORTED_KEYS.has(key)) continue;
    if (key in UNSUPPORTED) {
      if (isNeutralValue(key, value)) continue;
      throw unsupportedParameter(key, UNSUPPORTED[key]);
    }
    throw unsupportedParameter(key, "unknown parameter");
  }

  const result = chatCompletionRequestSchema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const path = issue.path.map(String).join(".");
    throw invalidRequest(`Invalid request: ${path ? `'${path}' ` : ""}${issue.message}`, path || null);
  }
  const req = result.data;
  if (req.n !== null && req.n !== undefined && req.n !== 1) {
    throw unsupportedParameter("n", "only n=1 is supported");
  }
  if (
    req.max_tokens != null &&
    req.max_completion_tokens != null &&
    req.max_tokens !== req.max_completion_tokens
  ) {
    throw invalidRequest("Set only one of 'max_tokens' and 'max_completion_tokens'.", "max_tokens");
  }
  if (req.tool_choice !== undefined && typeof req.tool_choice === "object") {
    const name = req.tool_choice.function.name;
    if (!req.tools?.some((t) => t.function.name === name)) {
      throw invalidRequest(`tool_choice names function '${name}', which is not in 'tools'.`, "tool_choice");
    }
  }
  if ((req.tool_choice === "required" || typeof req.tool_choice === "object") && !req.tools?.length) {
    throw invalidRequest("tool_choice requires 'tools' to be provided.", "tool_choice");
  }
  validateToolMessageReferences(req);
  return req;
}

/** Every tool message must answer a tool call issued by an earlier assistant message. */
function validateToolMessageReferences(req: ChatCompletionRequest): void {
  const issued = new Set<string>();
  req.messages.forEach((m, i) => {
    if (m.role === "assistant") m.tool_calls?.forEach((tc) => issued.add(tc.id));
    if (m.role === "tool" && !issued.has(m.tool_call_id)) {
      throw invalidRequest(
        `messages[${i}] is a tool result for unknown tool_call_id '${m.tool_call_id}'.`,
        `messages.${i}.tool_call_id`,
      );
    }
  });
}

// ---- Mapping to normalized types --------------------------------------------------

function mapContent(c: z.infer<typeof content>): MessageContent {
  if (typeof c === "string") return c;
  return c.map(
    (p): ContentPart =>
      p.type === "text"
        ? { type: "text", text: p.text }
        : { type: "image_url", imageUrl: { url: p.image_url.url, ...(p.image_url.detail ? { detail: p.image_url.detail } : {}) } },
  );
}

export function toNormalizedMessages(req: ChatCompletionRequest): ChatMessage[] {
  return req.messages.map((m): ChatMessage => {
    switch (m.role) {
      case "system":
      case "developer":
        return { role: "system", content: mapContent(m.content), ...(m.name ? { name: m.name } : {}) };
      case "user":
        return { role: "user", content: mapContent(m.content), ...(m.name ? { name: m.name } : {}) };
      case "assistant":
        return {
          role: "assistant",
          content: m.content == null ? null : mapContent(m.content),
          ...(m.name ? { name: m.name } : {}),
          ...(m.tool_calls?.length
            ? { toolCalls: m.tool_calls.map((tc) => ({ id: tc.id, type: "function" as const, function: { ...tc.function } })) }
            : {}),
        };
      case "tool":
        return { role: "tool", toolCallId: m.tool_call_id, content: mapContent(m.content) };
    }
  });
}

export function toModelParameters(req: ChatCompletionRequest): ModelParameters {
  const p: ModelParameters = {};
  if (req.temperature != null) p.temperature = req.temperature;
  if (req.top_p != null) p.topP = req.top_p;
  const maxTokens = req.max_completion_tokens ?? req.max_tokens;
  if (maxTokens != null) p.maxTokens = maxTokens;
  if (req.stop != null) p.stop = typeof req.stop === "string" ? [req.stop] : req.stop;
  if (req.frequency_penalty != null) p.frequencyPenalty = req.frequency_penalty;
  if (req.presence_penalty != null) p.presencePenalty = req.presence_penalty;
  if (req.seed != null) p.seed = req.seed;
  if (req.parallel_tool_calls !== undefined) p.parallelToolCalls = req.parallel_tool_calls;
  if (req.response_format) p.responseFormat = toResponseFormat(req.response_format);
  return p;
}

function toResponseFormat(rf: z.infer<typeof responseFormat>): ResponseFormat {
  if (rf.type !== "json_schema") return { type: rf.type };
  const js = rf.json_schema;
  return {
    type: "json_schema",
    jsonSchema: {
      name: js.name,
      ...(js.description !== undefined ? { description: js.description } : {}),
      ...(js.schema !== undefined ? { schema: js.schema } : {}),
      ...(js.strict != null ? { strict: js.strict } : {}),
    },
  };
}

export function toToolDefinitions(req: ChatCompletionRequest): ToolDefinition[] | undefined {
  if (!req.tools?.length) return undefined;
  return req.tools.map((t) => ({
    type: "function",
    function: {
      name: t.function.name,
      ...(t.function.description !== undefined ? { description: t.function.description } : {}),
      ...(t.function.parameters !== undefined ? { parameters: t.function.parameters } : {}),
      ...(t.function.strict != null ? { strict: t.function.strict } : {}),
    },
  }));
}

export function toToolChoice(req: ChatCompletionRequest): ToolChoice | undefined {
  return req.tool_choice;
}
