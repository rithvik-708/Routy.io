import type { MessageContent } from "../../inference/inference.types.js";

/**
 * Text-level signal detection. All patterns are linear-time (no nested
 * quantifiers) and run on bounded slices of text, so cost is bounded regardless
 * of request size. Keyword hits are signals, not proof: the classifier combines
 * several of them.
 */

export function textOf(content: MessageContent | null | undefined): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  let out = "";
  for (const p of content) if (p.type === "text") out += (out ? "\n" : "") + p.text;
  return out;
}

export function imageCountOf(content: MessageContent | null | undefined): number {
  if (content == null || typeof content === "string") return 0;
  return content.filter((p) => p.type === "image_url").length;
}

/** Head + tail slice of at most `max` characters. */
export function scanSlice(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const half = Math.floor(max / 2);
  return { text: `${text.slice(0, half)}\n${text.slice(text.length - half)}`, truncated: true };
}

const FENCE = /```/g;
const CODE_LINE =
  /^[ \t]*(?:def |class |function |async function |const |let |var |import |export |from \S+ import|#include|public |private |protected |fn |func |package |interface |type \w+ =|return\b|if \(|for \(|while \()/gm;
const CODE_PUNCT_LINE = /[{};][ \t]*$/gm;
const INLINE_CODE = /`[^`\n]{2,80}`/g;

const MATH_EXPR = /\d[ \t]*[-+*/^×÷=][ \t]*\d/;
const MATH_LATEX = /\\(?:frac|sum|int|sqrt|prod|lim|cdot|binom)\b|\$[^$\n]{1,200}\$/;
const MATH_SYMBOLS = /[∑∫√≤≥≠∞π∂]/;
const MATH_WORDS =
  /\b(?:integral|derivative|equation|solve for|probability|prime numbers?|factorial|modulo|matrix|matrices|theorem|prove that|eigen\w*|polynomial|arithmetic|calculate|compute the (?:value|sum|product)|how many|percent(?:age)?|average of|expected value)\b/i;

const STRUCTURED_FORMAT = /\b(?:json|yaml|csv|xml|markdown table|a table|schema|key-value)\b/i;
const OUTPUT_VERB = /\b(?:return|respond|output|format|produce|give|reply|answer|emit|generate)\b/i;
const ONLY_FORMAT = /\b(?:only (?:valid )?json|as json|in json|json object|json format|valid json)\b/i;

const REASONING_INSTR =
  /\b(?:step[- ]by[- ]step|think (?:carefully|through|hard)|explain (?:your|the) reasoning|show your work|reason about|justify|walk me through)\b/i;
const GENERAL_REASONING =
  /\b(?:why|explain|compare|trade-?offs?|pros and cons|analy[sz]e|evaluate|reasoning|implications?|difference between|how does|how do)\b/i;

const SUBTASK_LIST_LINE = /^[ \t]*(?:\d{1,2}[.)]|[-*•])[ \t]+\S/gm;
const SUBTASK_CONNECTOR = /\b(?:then|also|additionally|finally|after that|and make sure|as well as)\b/gi;

// Linear: one word character, a dot and a known extension; or a relative path prefix.
const FILE_REF =
  /\w\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|json|ya?ml|md|toml|sql|sh|css|scss|html|vue|svelte)\b|(?:\.\/|\bsrc\/|\blib\/|\btests?\/)\w/;

const DEBUGGING =
  /\b(?:bug|bugs|error|errors|exception|stack ?trace|traceback|fails?|failing|failed|crash(?:es|ing)?|broken|doesn'?t work|not working|wrong (?:output|result)|fix|debug|TypeError|ReferenceError|SyntaxError|undefined is not|segfault|NullPointer\w*|off-by-one|regression)\b/i;

const CODE_GEN_VERB = /\b(?:implement|write|create|build|add|generate|refactor|develop|code up|scaffold|port)\b/i;
const CODE_NOUN =
  /\b(?:function|functions|class|classes|module|api|endpoint|script|program|component|unit tests?|tests|cli|library|service|scheduler|parser|algorithm|method|feature|server|handler|hook|query|regex|typescript|javascript|python|rust|golang|java|sql)\b/i;

const CODE_REVIEW = /\b(?:review|critique|code smells?|improve (?:this|the|my) code|feedback on|audit|security issues|what'?s wrong with this code|is this code)\b/i;
const SUMMARIZE = /\b(?:summari[sz]e|summary|tl;?dr|key points|condense|main points|in brief|abstract of)\b/i;
const EXTRACT = /\b(?:extract|parse|pull out|list all|find all|identify (?:all|the|every)|which (?:names|dates|emails|entities)|from (?:this|the following) (?:text|document|log))\b/i;
const ADVANCED =
  /\b(?:concurren\w*|distributed|thread-safe|lock-free|race conditions?|deadlocks?|scal(?:able|ability|ing)|architect\w*|optimi[sz]\w*|performance|asynchronous|parallel\w*|transactions?|consensus|fault[- ]toleran\w*|multi-file|end-to-end|retries|backoff|caching strategy|security)\b/i;
const QUESTION_START = /^[ \t]*(?:what|who|when|where|which|how|is|are|does|do|can|could|should|why)\b/i;

function countMatches(re: RegExp, text: string, cap = 1_000): number {
  re.lastIndex = 0;
  let n = 0;
  while (re.exec(text) !== null && n < cap) n++;
  re.lastIndex = 0;
  return n;
}

export interface CodeSignals {
  codeBlockCount: number;
  containsCode: boolean;
}

export function detectCode(text: string): CodeSignals {
  const fences = countMatches(FENCE, text);
  const codeBlockCount = Math.floor(fences / 2);
  if (codeBlockCount > 0) return { codeBlockCount, containsCode: true };
  const codeLines = countMatches(CODE_LINE, text, 50);
  const punctLines = countMatches(CODE_PUNCT_LINE, text, 50);
  const inline = countMatches(INLINE_CODE, text, 50);
  return { codeBlockCount: 0, containsCode: codeLines >= 2 || (codeLines >= 1 && punctLines >= 2) || punctLines >= 4 || inline >= 3 };
}

export function looksStructuredData(text: string): boolean {
  const t = text.trimStart();
  if ((t.startsWith("{") || t.startsWith("[")) && /"[^"\n]{1,64}"[ \t]*:/.test(t)) return true;
  // CSV-ish: several lines with the same number (>=2) of commas.
  const lines = text.split("\n", 12).filter((l) => l.trim());
  if (lines.length >= 3) {
    const commas = lines.map((l) => countMatches(/,/g, l, 100));
    if (commas[0]! >= 2 && commas.every((c) => c === commas[0])) return true;
  }
  return /<\?xml|^\s*<\w+[^>]*>[\s\S]{0,200}<\/\w+>/.test(text.slice(0, 2_000));
}

export interface TaskTextSignals {
  containsMath: boolean;
  structuredOutputRequired: boolean;
  reasoningInstructions: boolean;
  subtaskCount: number;
  fileReferences: boolean;
  debuggingInstructions: boolean;
  codeGenerationIntent: boolean;
  codeReviewIntent: boolean;
  summarizationIntent: boolean;
  extractionIntent: boolean;
  generalReasoningIntent: boolean;
  advancedTopic: boolean;
  questionForm: boolean;
}

/** Signals about what the latest instruction asks for. `text` must already be bounded. */
export function analyzeTaskText(text: string): TaskTextSignals {
  const listItems = countMatches(SUBTASK_LIST_LINE, text, 20);
  const connectors = countMatches(SUBTASK_CONNECTOR, text, 20);
  const subtaskCount = text.trim() ? Math.max(1, listItems, Math.min(connectors + 1, 6)) : 0;
  const structuredOutputRequired = ONLY_FORMAT.test(text) || (STRUCTURED_FORMAT.test(text) && OUTPUT_VERB.test(text));
  return {
    containsMath: MATH_EXPR.test(text) || MATH_LATEX.test(text) || MATH_SYMBOLS.test(text) || MATH_WORDS.test(text),
    structuredOutputRequired,
    reasoningInstructions: REASONING_INSTR.test(text),
    subtaskCount,
    fileReferences: FILE_REF.test(text),
    debuggingInstructions: DEBUGGING.test(text),
    codeGenerationIntent: CODE_GEN_VERB.test(text) && CODE_NOUN.test(text),
    codeReviewIntent: CODE_REVIEW.test(text),
    summarizationIntent: SUMMARIZE.test(text),
    extractionIntent: EXTRACT.test(text),
    generalReasoningIntent: GENERAL_REASONING.test(text),
    advancedTopic: ADVANCED.test(text),
    questionForm: text.includes("?") || QUESTION_START.test(text),
  };
}
