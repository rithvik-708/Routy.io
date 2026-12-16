import type { TokenUsage } from "./inference.types.js";

/** Usage as Anthropic reports it: `input_tokens` excludes cache reads and cache writes. */
export interface AnthropicUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/**
 * Anthropic usage → TokenUsage (OpenAI semantics: inputTokens includes cached reads and writes).
 * Missing counts stay null; nothing is fabricated.
 */
export function fromAnthropicUsage(u: AnthropicUsage | null | undefined): TokenUsage {
  if (!u || (u.input_tokens == null && u.output_tokens == null)) {
    return { inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" };
  }
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const input = u.input_tokens == null ? null : u.input_tokens + read + write;
  const output = u.output_tokens ?? null;
  const usage: TokenUsage = {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input !== null && output !== null ? input + output : null,
    source: "provider",
  };
  if (u.cache_read_input_tokens != null) usage.cachedInputTokens = u.cache_read_input_tokens;
  if (u.cache_creation_input_tokens != null) usage.cacheWriteInputTokens = u.cache_creation_input_tokens;
  return usage;
}

/** TokenUsage → Anthropic's counts: input_tokens without cache reads and writes. */
export function toAnthropicUsage(u: TokenUsage | null): {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
} {
  const read = typeof u?.cachedInputTokens === "number" ? u.cachedInputTokens : undefined;
  const write = typeof u?.cacheWriteInputTokens === "number" ? u.cacheWriteInputTokens : undefined;
  const input = Math.max(0, (u?.inputTokens ?? 0) - (read ?? 0) - (write ?? 0));
  return {
    input_tokens: input,
    output_tokens: u?.outputTokens ?? 0,
    ...(read !== undefined ? { cache_read_input_tokens: read } : {}),
    ...(write !== undefined ? { cache_creation_input_tokens: write } : {}),
  };
}
