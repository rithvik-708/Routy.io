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
// Terms that are mathematical on their own.
const MATH_WORDS =
  /\b(?:integral|derivative|equation|solve for|probability|prime numbers?|factorial|modulo|matrix|matrices|theorem|prove that|eigen\w*|polynomial|arithmetic|expected value)\b/i;
// Counting and averaging phrases are mathematical only with numbers to work on: "how many
// places call legacyFormat" is a code-search question, "how many are divisible by 3 below 100" is not.
const MATH_WORDS_WEAK = /\b(?:calculate|compute the (?:value|sum|product)|how many|percent(?:age)?|average of)\b/i;
const NUMBER = /\b\d+(?:\.\d+)?\b/g;
const FENCED_BLOCK = /```[^`]*```/g;

const STRUCTURED_FORMAT = /\b(?:json|yaml|csv|xml|markdown table|a table|schema|key-value)\b/i;
const OUTPUT_VERB = /\b(?:return|respond|output|format|produce|give|reply|answer|emit|generate)\b/i;
const ONLY_FORMAT = /\b(?:only (?:valid )?json|as json|in json|json object|json format|valid json)\b/i;

const REASONING_INSTR =
  /\b(?:step[- ]by[- ]step|think (?:carefully|through|hard|it through)|explain (?:your|the) reasoning|show your work|reason about|justify|walk me through)\b/i;
const GENERAL_REASONING =
  /\b(?:why|explain|compare|trade-?offs?|pros and cons|analy[sz]e|evaluate|reasoning|implications?|difference between|how does|how do)\b/i;

/**
 * A follow-up step that checks or reports on the work rather than adding to it: "then run
 * the tests", "finally verify they pass", "and report the result". Agents are always told
 * to do this; it says nothing about how much work the task is (R-41).
 */
const FOLLOW_UP_STEP = String.raw`(?:run|re-?run|execute|verify|confirm|check|ensure|make sure|report|show|print|commit|push|test (?:it|them|that|this|everything))\b`;
/**
 * A list item is a subtask only when it is a work item: it starts with a verb that adds work
 * ("Add tests", "3. Implement the parser"). Requirement bullets describe the same work and
 * are not subtasks: "point is [x, y]", "Don't mutate the inputs", "Must be O(n)" (R-50). A
 * list item that is only a follow-up step ("3. Run npm test") is not one either.
 */
const WORK_VERB = String.raw`(?:add|implement|write|create|build|design|develop|fix|update|refactor|remove|delete|rename|replace|move|extract|convert|migrate|port|introduce|split|merge|rewrite|document|generate|set up|configure|install|upgrade|integrate|wire|change|modify|make(?![ \t]+sure)|improve|optimi[sz]e|clean up|test|debug|parse|compute|deploy|read|review|investigate|analy[sz]e|reproduce|find|identify|locate|trace|profile|benchmark|measure|explore|plan|outline|draft|scaffold|enable|disable|expose|bump)`;
const SUBTASK_LIST_LINE = new RegExp(
  String.raw`^[ \t]*(?:\d{1,2}[.)]|[-*•])[ \t]+(?:\[[ xX]\][ \t]+)?(?:(?:then|and|also|finally)[ \t]+)?(?!${FOLLOW_UP_STEP})${WORK_VERB}\b`,
  "gim",
);
// A connector that only introduces the answer format ("then end your reply with ANSWER: ...")
// or a follow-up step ("then run the tests") does not start another subtask. "and make sure"
// is not a connector: it introduces a check or a constraint on the same work.
const SUBTASK_CONNECTOR = new RegExp(
  String.raw`\b(?:then|also|additionally|finally|after that|as well as)\b(?![ \t,]+(?:end|reply|respond|answer|return|output|format|give (?:your|the|a) (?:final )?answer|${FOLLOW_UP_STEP}))`,
  "gi",
);

// Linear: one word character, a dot and a known extension; or a relative path prefix.
const FILE_REF =
  /\w\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|json|ya?ml|md|toml|sql|sh|css|scss|html|vue|svelte)\b|(?:\.\/|\bsrc\/|\blib\/|\btests?\/)\w/;

// A report of something going wrong. "error", "exception" and "fail" alone are not enough:
// specifications use them too ("must throw an Error", "would fail if a behaviour broke").
const DEBUGGING =
  /\b(?:bugs?|buggy|broken|crash(?:es|ed|ing)?|debug(?:ging)?|stack ?trace|traceback|regression|not working|doesn'?t work|isn'?t working|wrong (?:output|outputs|result|results|answer|totals?|values?)|fix(?:es|ed|ing)?|fail(?:s|ed|ing)? (?:\w+ ){0,2}tests?|tests? (?:are|is) failing|undefined is not|segfault|NullPointer\w*|off-by-one|(?:i|we) (?:get|got|am getting|are getting|see|keep getting) (?:an? |this |the )?(?:error|exception))\b/i;
/** A JavaScript error name: a symptom when reported ("crashes with TypeError")... */
const ERROR_NAME = /\b(?:TypeError|ReferenceError|SyntaxError)\b/;
/** ...but a requirement when the code is to throw it ("throws a TypeError when text is not a string", R-50). */
const SPEC_ERROR = /\b(?:throws?|throwing|thrown|raises?|raising|rejects?(?: with)?|rejecting(?: with)?) (?:an? |the )?`?(?:TypeError|ReferenceError|SyntaxError|RangeError|Error)\b/gi;
const reportsError = (text: string) => DEBUGGING.test(text) || ERROR_NAME.test(text.replace(SPEC_ERROR, " "));
/** The request asks for a change that repairs something (not just to find or explain it). */
const FIX_REQUEST = /\b(?:fix(?:es|ed|ing)?|repair|patch|make (?:it|them|the (?:\w+ )?tests?) pass)\b/i;

const CODE_GEN_VERBS = new Set(["implement", "write", "create", "build", "add", "generate", "develop", "scaffold", "port"]);
/** Refactoring is code work whatever it is applied to. */
const REFACTOR = /\brefactor(?:s|ed|ing)?\b/i;
const CODE_NOUN =
  /^(?:function|functions|class|classes|module|modules|api|endpoint|script|program|component|test|tests|suite|cli|library|service|scheduler|parser|algorithm|method|methods|feature|server|handler|hook|query|regex|typescript|javascript|python|rust|golang|java|sql|option|flag|implementation)$/i;
// Source files only: writing answers.json or notes.md is producing data or prose, not code.
const SOURCE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|css|scss|html|vue|svelte|sql)$/i;
/** How many words after a generation verb its object may start (e.g. "add a `--json` option to the CLI"). */
const CODE_GEN_WINDOW = 6;

/** Asks to explore or analyse an existing codebase and report, rather than to change code. */
const EXPLORATION =
  /\b(?:explore (?:this|the) (?:repo|repository|codebase|project)|investigate|look through|answer the following questions|find out|analy[sz]e the (?:import|dependency|module|call) (?:graph|structure|tree)|map (?:out )?the (?:dependencies|imports|modules)|which (?:files|modules) (?:import|use|call|reference)|how many (?:files|places|modules|call sites))\b/i;
const NO_CODE_CHANGE = /\b(?:do not|don'?t|without) (?:modify|modifying|change|changing|edit|editing) (?:the |any )?(?:source|code|files|src)\b/i;
/** The response must be exactly a given format (strict output contract). */
const STRICT_FORMAT = /\b(?:only (?:a |valid |one )?json|exactly these keys|with exactly (?:the following|these) (?:keys|fields))\b/i;

const CODE_REVIEW = /\b(?:review|critique|code smells?|improve (?:this|the|my) code|feedback on|audit|security issues|what'?s wrong with this code|is this code)\b/i;
const SUMMARIZE = /\b(?:summari[sz]e|summary|tl;?dr|key points|condense|main points|in brief|abstract of)\b/i;
const EXTRACT = /\b(?:extract|parse|pull out|list all|find all|identify (?:all|the|every)|which (?:names|dates|emails|entities)|from (?:this|the following) (?:text|document|log))\b/i;
const ADVANCED =
  /\b(?:concurren\w*|distributed|thread-safe|lock-free|race conditions?|deadlocks?|scal(?:able|ability|ing)|architect\w*|optimi[sz]\w*|performance|asynchronous|parallel\w*|transactions?|consensus|fault[- ]toleran\w*|multi-file|end-to-end|retries|backoff|caching strategy|security)\b/i;
/** Advanced-topic terms in a text (the same signal as TaskTextSignals.advancedTopic). */
export const mentionsAdvancedTopic = (text: string): boolean => ADVANCED.test(text);

/**
 * Documents an instruction points at ("according to the specification in README.md", "see
 * docs/SPEC.md"): their lower-cased base names. Bounded.
 */
const DOC_REF = /(?:^|[\s`'"(\[])((?:[\w.-]+\/)*[\w.-]+\.(?:md|markdown|txt|rst|adoc))\b/gi;
export function referencedDocuments(text: string): string[] {
  const out = new Set<string>();
  DOC_REF.lastIndex = 0;
  for (let m = DOC_REF.exec(text), n = 0; m !== null && n < 16; m = DOC_REF.exec(text), n++) out.add(m[1]!.split("/").pop()!.toLowerCase());
  DOC_REF.lastIndex = 0;
  return [...out];
}

const QUESTION_START = /^[ \t]*(?:what|who|when|where|which|how|is|are|does|do|can|could|should|why)\b/i;

function countMatches(re: RegExp, text: string, cap = 1_000): number {
  re.lastIndex = 0;
  let n = 0;
  while (re.exec(text) !== null && n < cap) n++;
  re.lastIndex = 0;
  return n;
}

/** Pasted blocks at least this long are data to work on, not instructions. */
const PASTED_BLOCK_MIN_CHARS = 1_000;
const MAX_BLOCKS = 32;

/**
 * The instruction part of a message: large pasted blocks (fenced with ``` or wrapped in a
 * tag such as <log>...</log>) are replaced by a placeholder, so words inside a pasted log or
 * document ("ERROR", "failed", numbers) are not read as what the user asks for. Short blocks
 * stay: a 10-line function under review is part of the request. Linear in the text length.
 */
export function instructionText(text: string): string {
  const cut: Array<[number, number]> = [];
  let from = 0;
  for (let n = 0; n < MAX_BLOCKS; n++) {
    const start = text.indexOf("```", from);
    if (start < 0) break;
    const end = text.indexOf("```", start + 3);
    if (end < 0) break;
    if (end - start >= PASTED_BLOCK_MIN_CHARS) cut.push([start, end + 3]);
    from = end + 3;
  }
  const TAG_OPEN = /<([A-Za-z][\w-]{0,30})>/g;
  for (let n = 0; n < MAX_BLOCKS; n++) {
    const m = TAG_OPEN.exec(text);
    if (!m) break;
    const close = text.indexOf(`</${m[1]}>`, m.index + m[0].length);
    if (close < 0) continue;
    if (close - m.index >= PASTED_BLOCK_MIN_CHARS) cut.push([m.index, close + m[1]!.length + 3]);
    TAG_OPEN.lastIndex = close;
  }
  if (cut.length === 0) return text;
  cut.sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [s, e] of cut) {
    if (s < pos) continue; // nested or overlapping block already removed
    out += `${text.slice(pos, s)}\n[pasted content]\n`;
    pos = e;
  }
  return out + text.slice(pos);
}

/**
 * A bare "go on" from the user (or an agent's synthetic continuation): no task of its own,
 * so the task is still the one the conversation started with (R-41).
 */
const CONTINUATION = /^[ \t]*(?:continue|go on|proceed|keep going|carry on|go ahead|resume|next|ok(?:ay)?|yes)[ \t]*[.!]*[ \t]*$/i;
export const isContinuation = (text: string): boolean => text.length <= 40 && CONTINUATION.test(text);

/**
 * A test run that reports failures: node:test / TAP ("# fail 3", "not ok 4"), jest and vitest
 * ("FAIL src/x.test.ts", "Tests: 2 failed", "3 failed"), mocha ("2 failing"), spec reporters
 * (✖, ✗) and assertion errors. Zero counts do not match.
 */
const TEST_FAILURES =
  /(?:^|\n)[ \t]*(?:#[ \t]*fail[ \t]+[1-9]|not ok[ \t]+\d|FAIL\b|[✖✗×][ \t]+\S)|\b[1-9]\d*[ \t]+(?:failing|failed)\b|\bAssertionError\b/;
export const reportsFailingTests = (text: string): boolean => TEST_FAILURES.test(text);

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

/**
 * A code-generation verb whose object, within a few words, is a code noun or a source
 * file ("implement the unfinished functions", "create src/validate.mjs"), or any form of
 * "refactor". A verb and a code noun far apart in unrelated sentences is not enough.
 */
export function detectCodeGeneration(text: string): boolean {
  if (REFACTOR.test(text)) return true;
  const words = text.split(/\s+/, 5_000);
  for (let i = 0; i < words.length; i++) {
    if (!CODE_GEN_VERBS.has(clean(words[i]!).toLowerCase())) continue;
    for (let j = i + 1; j <= Math.min(words.length - 1, i + CODE_GEN_WINDOW); j++) {
      const raw = words[j]!.replace(/^[`'"(]+|[`'".,:;)!?]+$/g, "");
      if (SOURCE_FILE.test(raw) || CODE_NOUN.test(clean(raw))) return true;
      if (/[.!?;:]$/.test(words[j]!)) break; // the object ends with the clause
    }
  }
  return false;
}

const clean = (w: string) => w.replace(/[^A-Za-z0-9_-]/g, "");

/** Math words and notation, outside fenced code (line numbers and code arithmetic are not maths). */
function detectMath(text: string): boolean {
  const prose = text.replace(FENCED_BLOCK, " ");
  if (MATH_EXPR.test(prose) || MATH_LATEX.test(prose) || MATH_SYMBOLS.test(prose) || MATH_WORDS.test(prose)) return true;
  return MATH_WORDS_WEAK.test(prose) && countMatches(NUMBER, prose, 3) >= 2;
}

export interface TaskTextSignals {
  containsMath: boolean;
  structuredOutputRequired: boolean;
  reasoningInstructions: boolean;
  subtaskCount: number;
  fileReferences: boolean;
  debuggingInstructions: boolean;
  /** Asks for a repair (fix, patch, make the tests pass), as opposed to finding or explaining a problem. */
  fixRequested: boolean;
  codeGenerationIntent: boolean;
  codeReviewIntent: boolean;
  summarizationIntent: boolean;
  extractionIntent: boolean;
  generalReasoningIntent: boolean;
  advancedTopic: boolean;
  questionForm: boolean;
  /** Explore or analyse an existing codebase and report (e.g. dependency analysis, inventories). */
  explorationIntent: boolean;
  /** Explicitly forbids changing the code ("do not modify the source files"). */
  noCodeChange: boolean;
  /** The response must follow an exact format ("only a JSON object", "exactly these keys"). */
  strictOutputFormat: boolean;
}

/** Signals about what the latest instruction asks for. `text` must already be bounded. */
export function analyzeTaskText(text: string): TaskTextSignals {
  const listItems = countMatches(SUBTASK_LIST_LINE, text, 20);
  const connectors = countMatches(SUBTASK_CONNECTOR, text, 20);
  const subtaskCount = text.trim() ? Math.max(1, listItems, Math.min(connectors + 1, 6)) : 0;
  const structuredOutputRequired = ONLY_FORMAT.test(text) || (STRUCTURED_FORMAT.test(text) && OUTPUT_VERB.test(text));
  return {
    containsMath: detectMath(text),
    structuredOutputRequired,
    reasoningInstructions: REASONING_INSTR.test(text),
    subtaskCount,
    fileReferences: FILE_REF.test(text),
    debuggingInstructions: reportsError(text),
    fixRequested: FIX_REQUEST.test(text),
    codeGenerationIntent: detectCodeGeneration(text),
    codeReviewIntent: CODE_REVIEW.test(text),
    summarizationIntent: SUMMARIZE.test(text),
    extractionIntent: EXTRACT.test(text),
    generalReasoningIntent: GENERAL_REASONING.test(text),
    advancedTopic: ADVANCED.test(text),
    questionForm: text.includes("?") || QUESTION_START.test(text),
    explorationIntent: EXPLORATION.test(text),
    noCodeChange: NO_CODE_CHANGE.test(text),
    strictOutputFormat: STRICT_FORMAT.test(text),
  };
}
