/**
 * R-54: a model that returns its tool call as TEXT instead of a structured tool call.
 *
 * Some models (and their serving stacks) emit their native tool-call markup in the reply's content
 * when the provider does not parse it: `<tool_call>edit<arg_key>path</arg_key>...`, with
 * finish_reason "stop" and no structured tool_calls. A coding agent then takes the markup as the
 * final answer and ends the task with nothing done, while the turn looks successful. Report A,
 * medium task, run 2: 0/11 hidden tests, recorded as a successful turn.
 *
 * Detection is deliberately narrow: only an agent turn (the request carried tools) that returned
 * no structured tool call, and only known tool-call markup outside fenced code blocks and inline
 * code (a reply that shows such markup as code is talking about it, not calling a tool).
 */

/** Error code of a turn (or a discarded attempt) whose tool call came back as text. */
export const TOOL_CALL_AS_TEXT_CODE = "tool_call_as_text";

/**
 * Native tool-call markup of common model families: Qwen / GLM / Hermes style `<tool_call>`,
 * GLM's `<arg_key>` / `<arg_value>`, DeepSeek's `<｜tool▁call▁begin｜>` and the `<|tool_call...|>`
 * family, Mistral's `[TOOL_CALLS]`, Llama's `<function=name>`, and `<invoke name=`.
 */
const MARKUP =
  /<\/?tool_call>|<\/?arg_(?:key|value)>|<[|｜]tool[▁_]calls?(?:[▁_](?:section[▁_])?begin)?[|｜]>|\[TOOL_CALLS\]|<function=[\w.-]{1,64}>|<invoke name=/i;
const FENCED = /```[\s\S]*?(?:```|$)/g;
/** Inline code (`...` on one line): a reply that names the markup in prose is talking about it too. */
const INLINE_CODE = /`[^`\n]+`/g;

/** Tool-call markup in reply text, outside fenced code blocks and inline code. */
export function containsToolCallMarkup(text: string): boolean {
  if (!text) return false;
  return MARKUP.test(text.replace(FENCED, " ").replace(INLINE_CODE, " "));
}

/** The fields of a finished reply that decide whether its tool call came back as text. */
export interface TextToolCallInput {
  requestHadTools: boolean;
  toolCallCount: number;
  content: string;
}

/** An agent turn that returned no structured tool call, but tool-call markup in its text. */
export function isToolCallAsText(r: TextToolCallInput): boolean {
  return r.requestHadTools && r.toolCallCount === 0 && containsToolCallMarkup(r.content);
}

/**
 * Opening markup a reply's content can start with. While a streamed agent reply that can still
 * fall back has only produced a prefix of one of these (leading whitespace aside), it is held
 * back: if it turns out to be a tool call written as text, another model can still answer.
 */
const OPENERS = ["<tool_call>", "<|tool_call", "<|tool_calls", "<｜tool▁call", "<｜tool▁calls", "[TOOL_CALLS]", "<function=", "<invoke name="];
const MAX_OPENER = Math.max(...OPENERS.map((o) => o.length));

/**
 * How the start of a streamed reply's content relates to tool-call markup: "markup" (it starts
 * with an opener), "maybe" (it is still a prefix of one), or "text" (it cannot be one).
 */
export function classifyContentStart(content: string): "markup" | "maybe" | "text" {
  const t = content.trimStart().toLowerCase();
  if (t.length === 0) return "maybe";
  for (const o of OPENERS) {
    const lo = o.toLowerCase();
    if (t.startsWith(lo)) return "markup";
    if (t.length < lo.length && lo.startsWith(t)) return "maybe";
  }
  return t.length < MAX_OPENER && t.startsWith("<") ? "maybe" : "text";
}

/**
 * Collects a streamed reply's content, bounded, to check it for tool-call markup at the end. The
 * head is kept (markup normally starts the reply or follows a short preamble).
 */
export class ContentScanner {
  private text = "";
  constructor(private readonly maxChars = 64_000) {}
  feed(delta: string): void {
    if (this.text.length < this.maxChars) this.text += delta.slice(0, this.maxChars - this.text.length);
  }
  get content(): string {
    return this.text;
  }
}
