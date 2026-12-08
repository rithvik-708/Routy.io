import type { ChatResult } from "./client.js";

/**
 * Token ESTIMATES for requests whose provider reported no usage (issue #11): a request that
 * failed or timed out reports none, so provider-reported totals are lower bounds.
 *
 * Provider-reported counts and estimates are never mixed. Run records keep provider counts in
 * inputTokens / outputTokens / reasoningTokens exactly as reported, and estimates in a separate
 * estimatedTokens field; reports show estimates in their own, labelled columns. Routy's own
 * telemetry never estimates token counts.
 *
 * Method, the same heuristic the gateway uses for routing decisions (charsPerToken 4, plus 4
 * tokens per message for role markers):
 * - input: the request as sent: message text, tool-call names and arguments, tool results, and
 *   the tool definitions (schemas) offered.
 * - output: what was received before the request ended: content, reasoning and tool-call names and
 *   arguments. For a stream that failed midway this is a lower bound: the provider may have
 *   generated more than reached the client.
 * Models use different tokenizers: an estimate can be off by tens of percent either way.
 */
export const CHARS_PER_TOKEN = 4;
export const TOKENS_PER_MESSAGE = 4;
export const TOKEN_ESTIMATE_METHOD = `chars/${CHARS_PER_TOKEN} (+${TOKENS_PER_MESSAGE} per message) of the request sent and of the output received`;

export interface EstimatedTokens {
  /** Estimated input tokens of the requests whose provider usage was missing. */
  input: number;
  /** Estimated output tokens received in those requests (a lower bound for a failed stream). */
  output: number;
  /** Requests (turns) the estimate covers. */
  turns: number;
  method: string;
}

/** Characters of a chat message's content, whether a string or an array of parts. */
function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    let n = 0;
    for (const part of content) {
      const text = (part as { text?: unknown })?.text;
      if (typeof text === "string") n += text.length;
    }
    return n;
  }
  return 0;
}

function toolCallChars(calls: unknown): number {
  if (!Array.isArray(calls)) return 0;
  let n = 0;
  for (const c of calls) {
    const fn = (c as { function?: { name?: unknown; arguments?: unknown } })?.function;
    if (typeof fn?.name === "string") n += fn.name.length;
    if (typeof fn?.arguments === "string") n += fn.arguments.length;
  }
  return n;
}

/** Estimated input tokens of a chat request (messages as sent, plus the tool definitions offered). */
export function estimateRequestTokens(messages: ReadonlyArray<Record<string, unknown>>, tools?: readonly unknown[]): number {
  let chars = tools && tools.length ? JSON.stringify(tools).length : 0;
  for (const m of messages) chars += contentChars(m["content"]) + toolCallChars(m["tool_calls"]);
  return Math.ceil(chars / CHARS_PER_TOKEN) + TOKENS_PER_MESSAGE * messages.length;
}

/** Estimated output tokens of what a response delivered (content, reasoning, tool calls). */
export function estimateReceivedTokens(r: Pick<ChatResult, "content" | "reasoning" | "toolCalls">): number {
  const chars = r.content.length + r.reasoning.length + toolCallChars(r.toolCalls);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Whether a request without usage got as far as a provider that read its prompt. Yes when the
 * response or its stream started, when anything arrived, or when it timed out while the
 * provider was working (Routy's provider_timeout / 504, or the client's own timeout: Routy
 * holds a stream's headers until the first data, so a client timeout before headers is a
 * provider still generating). No for a connection failure, a 4xx (validation, auth, rate
 * limits) or another gateway error, which are refused before a provider reads anything.
 */
export function reachedProvider(r: Pick<ChatResult, "ok" | "httpStatus" | "errorCode" | "ttftMs" | "content" | "reasoning" | "toolCalls">): boolean {
  if (r.ok || r.httpStatus === 200 || r.ttftMs !== null) return true;
  if (r.content.length > 0 || r.reasoning.length > 0 || r.toolCalls.length > 0) return true;
  return r.httpStatus === 504 || r.errorCode === "provider_timeout" || r.errorCode === "client_timeout";
}

/**
 * Estimates for one request, only for the counts its provider did not report. Null when the
 * provider reported both input and output counts. A request that never reached a provider
 * consumed nothing: its input estimate is 0, not the size of the prompt.
 */
export function estimateMissingUsage(
  r: Pick<ChatResult, "usage" | "ok" | "httpStatus" | "errorCode" | "ttftMs" | "content" | "reasoning" | "toolCalls">,
  messages: ReadonlyArray<Record<string, unknown>>,
  tools?: readonly unknown[],
): { input: number | null; output: number | null } | null {
  const inputMissing = typeof r.usage?.prompt_tokens !== "number";
  const outputMissing = typeof r.usage?.completion_tokens !== "number";
  if (!inputMissing && !outputMissing) return null;
  return {
    input: inputMissing ? (reachedProvider(r) ? estimateRequestTokens(messages, tools) : 0) : null,
    output: outputMissing ? estimateReceivedTokens(r) : null,
  };
}

/** Sum per-request estimates into a run's estimatedTokens; undefined when every request reported usage. */
export function sumEstimates(perRequest: ReadonlyArray<{ input: number | null; output: number | null } | null | undefined>): EstimatedTokens | undefined {
  const present = perRequest.filter((e): e is { input: number | null; output: number | null } => !!e);
  if (present.length === 0) return undefined;
  return {
    input: present.reduce((a, e) => a + (e.input ?? 0), 0),
    output: present.reduce((a, e) => a + (e.output ?? 0), 0),
    turns: present.length,
    method: TOKEN_ESTIMATE_METHOD,
  };
}
