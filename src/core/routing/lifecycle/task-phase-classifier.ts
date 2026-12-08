import type { ChatMessage } from "../../inference/inference.types.js";
import type { LifecycleConfig, TaskPhase } from "../routing.config.js";

export type ToolKind = "search" | "read" | "write" | "exec" | "plan" | "other";

export interface TaskPhaseResult {
  phase: TaskPhase;
  /** Heuristic rule strength in [0,1]. NOT a calibrated probability. */
  confidence: number;
  confidenceKind: "heuristic";
  explanation: string;
  /** Structured signals (tool kinds, flags). No text. */
  signals: string[];
}

const MAX_SCAN = 4_000;
const TEST_COMMAND = /\b(?:test|tests|jest|vitest|pytest|mocha|ava|tap|node --test|go test|cargo test|npm t)\b/i;
const EXPLORE_COMMAND = /^\s*(?:ls|dir|find|tree|cat|head|tail|grep|rg|git (?:status|log|diff|ls-files))\b/i;
const TEST_FAIL = /(?:\bfail(?:ed|ing|ures?|s)?\b|assertionerror|\bnot ok\b|✖|\btests? failed\b|exit code [1-9]|exit [1-9]\)|\berror\b)/i;
const TEST_PASS = /(?:all tests passed|\btests? passed\b|\bpass(?:ed)? \d+|# pass \d+|ℹ pass \d+|\b0 fail(?:ed|ures?)?\b|✔)/i;
const ZERO_FAIL = /(?:\bfail(?:ed|ures?)?:? 0\b|ℹ fail 0|# fail 0|\b0 failed\b|\b0 failing\b)/i;
const KW_REVIEW = /\b(?:review|audit|critique|code review|look over)\b/i;
const KW_DEBUG = /\b(?:fix|bug|broken|failing|fails|error|exception|traceback|crash|regression|debug)\b/i;
const KW_PLAN = /\b(?:plan|design|approach|architecture|strategy|outline|propose)\b/i;
const KW_TESTGEN = /\b(?:write|add|create) (?:unit )?tests?\b/i;

function textOf(m: ChatMessage | undefined): string {
  if (!m) return "";
  const c = (m as { content?: unknown }).content;
  if (typeof c === "string") return c.length > MAX_SCAN ? c.slice(0, MAX_SCAN / 2) + c.slice(-MAX_SCAN / 2) : c;
  if (Array.isArray(c)) {
    let s = "";
    for (const p of c) if (p && typeof p === "object" && (p as { type?: string }).type === "text") s += String((p as { text?: string }).text ?? "");
    return s.length > MAX_SCAN ? s.slice(0, MAX_SCAN / 2) + s.slice(-MAX_SCAN / 2) : s;
  }
  return "";
}

function tokens(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Map a tool name to a kind via exact name or name-token match (avoids "thread" matching "read"). */
export function toolKind(name: string, cfg: LifecycleConfig): ToolKind {
  const lower = name.toLowerCase();
  const toks = tokens(name);
  const order: Array<Exclude<ToolKind, "other">> = ["write", "exec", "plan", "search", "read"];
  for (const kind of order) {
    for (const pat of cfg.toolKinds[kind]) {
      const p = pat.toLowerCase();
      if (lower === p || toks.includes(p)) return kind;
    }
  }
  return "other";
}

interface ToolCallLite {
  name: string;
  args: string;
}

function toolCallsOf(m: ChatMessage): ToolCallLite[] {
  const tcs = (m as { toolCalls?: Array<{ name?: string; arguments?: string; function?: { name?: string; arguments?: string } }> }).toolCalls;
  if (!Array.isArray(tcs)) return [];
  return tcs.map((t) => ({ name: t.name ?? t.function?.name ?? "", args: String(t.arguments ?? t.function?.arguments ?? "").slice(0, 2_000) }));
}

/**
 * Deterministic, low-latency task-phase classification for an agent request.
 * Uses request structure (roles, tool names, whether a tool result shows test
 * failures) and the previous phase. Text is scanned in memory with bounded,
 * linear regexes and never persisted. Returns `unknown` when signals are weak.
 */
export function classifyTaskPhase(messages: ChatMessage[], opts: { cfg: LifecycleConfig; hasTools: boolean; previousPhase?: TaskPhase | null }): TaskPhaseResult {
  const result = (phase: TaskPhase, confidence: number, explanation: string, signals: string[]): TaskPhaseResult =>
    confidence < 0.35
      ? { phase: "unknown", confidence: Math.round(confidence * 100) / 100, confidenceKind: "heuristic", explanation: `weak signals (${explanation})`, signals }
      : { phase, confidence: Math.round(confidence * 100) / 100, confidenceKind: "heuristic", explanation, signals };

  if (messages.length === 0) return result("unknown", 0, "empty request", []);
  const last = messages[messages.length - 1]!;
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const assistantTurns = messages.filter((m) => m.role === "assistant").length;

  // First turn of a task, or a new user instruction.
  if (last.role === "user" || lastAssistant === -1) {
    const text = textOf(last);
    const sig = [`assistant_turns:${assistantTurns}`, `tools:${opts.hasTools}`];
    if (KW_REVIEW.test(text)) return result("review", 0.6, "user asks for a review", [...sig, "kw:review"]);
    if (KW_TESTGEN.test(text)) return result("planning", 0.45, "user asks for new tests (task start)", [...sig, "kw:test_generation"]);
    if (KW_DEBUG.test(text)) return result("debugging", 0.5, "user reports a defect to fix", [...sig, "kw:debug"]);
    if (KW_PLAN.test(text)) return result("planning", 0.6, "user asks for a plan or design", [...sig, "kw:plan"]);
    if (lastAssistant === -1 && opts.hasTools) return result("planning", 0.4, "start of an agent task", sig);
    return result("unknown", 0.2, "user message without phase keywords", sig);
  }

  if (last.role === "tool" && lastAssistant >= 0) {
    const calls = toolCallsOf(messages[lastAssistant]!);
    const kinds = calls.map((c) => toolKind(c.name, opts.cfg));
    const sig = [`assistant_turns:${assistantTurns}`, ...[...new Set(kinds)].map((k) => `last_tools:${k}`)];
    // Earlier tool kinds in the session's visible history (for "after edits" context).
    const earlier = new Set<ToolKind>();
    for (let i = 0; i < lastAssistant; i++) if (messages[i]!.role === "assistant") for (const c of toolCallsOf(messages[i]!)) earlier.add(toolKind(c.name, opts.cfg));
    const toolResults = messages.slice(lastAssistant + 1).filter((m) => m.role === "tool");
    const resultText = toolResults.map((m) => textOf(m)).join("\n");

    const testCall = calls.some((c, i) => (kinds[i] === "exec" && (TEST_COMMAND.test(c.name) || TEST_COMMAND.test(c.args))) || /test/i.test(c.name));
    if (testCall) {
      const failed = TEST_FAIL.test(resultText) && !ZERO_FAIL.test(resultText);
      const passed = TEST_PASS.test(resultText) || ZERO_FAIL.test(resultText);
      if (failed) return result("debugging", 0.7, "tests were run and the result shows failures", [...sig, "test_run", "test_failed"]);
      if (passed && (earlier.has("write") || kinds.includes("write"))) return result("completion", 0.6, "tests pass after code changes", [...sig, "test_run", "test_passed", "after_writes"]);
      if (passed) return result("testing", 0.55, "tests were run and pass", [...sig, "test_run", "test_passed"]);
      return result("testing", 0.5, "tests were run", [...sig, "test_run"]);
    }
    if (kinds.includes("write")) return result("implementation", 0.7, "the agent is editing files", sig);
    if (kinds.includes("plan")) return result("planning", 0.55, "the agent is updating its plan/todo list", sig);
    const onlySearch = kinds.length > 0 && kinds.every((k) => k === "search");
    const onlyRead = kinds.length > 0 && kinds.every((k) => k === "read");
    const exploreExec = calls.some((c, i) => kinds[i] === "exec" && EXPLORE_COMMAND.test(extractCommand(c.args)));
    if (onlySearch || (exploreExec && !kinds.includes("read"))) return result("repository_exploration", 0.7, "the agent is listing/searching files", sig);
    if (onlyRead) {
      if (earlier.has("write")) return result("code_analysis", 0.5, "re-reading code after edits", [...sig, "after_writes"]);
      return result("code_analysis", 0.6, "the agent is reading code", sig);
    }
    if (kinds.every((k) => k === "search" || k === "read") && kinds.length > 0) {
      return assistantTurns <= 3
        ? result("repository_exploration", 0.5, "early mix of searching and reading", sig)
        : result("code_analysis", 0.5, "mix of searching and reading", sig);
    }
    if (kinds.includes("exec")) return result("testing", 0.35, "the agent ran a command", sig);
    return result("unknown", 0.2, "unrecognised tool pattern", sig);
  }

  return result("unknown", 0.1, `last message role ${last.role}`, [`assistant_turns:${assistantTurns}`]);
}

/** Pull a shell command out of JSON tool arguments when present ({"command": "..."}). */
function extractCommand(args: string): string {
  try {
    const j = JSON.parse(args) as Record<string, unknown>;
    for (const k of ["command", "cmd", "script"]) if (typeof j[k] === "string") return j[k] as string;
  } catch {
    // not JSON
  }
  return args;
}
