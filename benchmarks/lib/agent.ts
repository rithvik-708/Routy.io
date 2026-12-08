import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ChatResult, RoutyClient, ToolCall } from "./client.js";
import { estimateMissingUsage } from "./token-estimate.js";
import { resolveInside, runNodeTests } from "./sandbox.js";
import { agentMaxTurns, type BenchTask } from "./tasks.js";

/**
 * Minimal coding-agent loop driven through Routy's tool calling. The model can only
 * act through four tools, all confined to the temporary workspace:
 *   list_files, read_file, write_file, run_tests
 * Test execution uses the same sandbox as evaluation (permission model, scrubbed env).
 */
export const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in the workspace (recursive).",
      parameters: { type: "object", properties: { path: { type: "string", description: "Directory relative to the workspace root. Default '.'" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file from the workspace.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a UTF-8 text file in the workspace with the full new content.",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    },
  },
  {
    type: "function",
    function: {
      name: "run_tests",
      description: "Run the project's test suite (node --test) and return its output.",
      parameters: { type: "object", properties: {} },
    },
  },
] as const;

export const AGENT_SYSTEM_PROMPT = [
  "You are a coding agent working in a small JavaScript (ES modules, Node 24) project.",
  "You can only act through the provided tools: list_files, read_file, write_file, run_tests.",
  "Inspect the relevant files, make the change, and run the tests to check your work.",
  "Do not modify test files. When the task is done, reply with a short summary and no tool calls.",
].join(" ");

/**
 * v2 tool set (dataset v2 only; v1 keeps AGENT_TOOLS byte-for-byte): adds a literal
 * search tool and lets run_tests target specific files.
 */
export const AGENT_TOOLS_V2 = [
  AGENT_TOOLS[0],
  AGENT_TOOLS[1],
  AGENT_TOOLS[2],
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search workspace files for a literal text (not a regex). Returns matching lines as path:line: text.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Literal text to find." },
          path: { type: "string", description: "Directory to search, relative to the workspace root. Default '.'" },
          ignore_case: { type: "boolean" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_tests",
      description: "Run tests with node --test and return the output. Without `files`, runs every *.test.mjs file in the workspace.",
      parameters: { type: "object", properties: { files: { type: "array", items: { type: "string" }, description: "Test files to run (workspace-relative)." } } },
    },
  },
] as const;

export const AGENT_SYSTEM_PROMPT_V2 = [
  "You are a coding agent working in a small JavaScript (ES modules, Node 24) repository.",
  "You can only act through the provided tools: list_files, read_file, write_file, search_files, run_tests.",
  "Explore the repository as needed, make the requested change, and run the tests to verify your work.",
  "Do not modify existing test files unless the task asks you to write tests. When the task is done, reply with a short summary and no tool calls.",
].join(" ");

export interface AgentTurn {
  ttftMs: number | null;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  executedModel: string | null;
  decisionId: string | null;
  requestId: string | null;
  finishReason: string | null;
  toolCalls: string[];
  retries: number;
  provider?: string | null;
  routingMode?: string | null;
  sessionAction?: string | null;
  reasoningTokens?: number | null;
  /**
   * Issue #11: estimates for counts the provider did not report for this turn (a failed or
   * timed-out request reports none). Absent when the provider reported them. Never a provider count.
   */
  estimatedTokens?: { input: number | null; output: number | null };
  /** Time spent executing this turn's tool calls (ms). */
  toolMs?: number;
}

export interface AgentOutcome {
  turns: AgentTurn[];
  toolCallCount: number;
  endedBy: "final_answer" | "max_turns" | "error" | "truncated" | "timeout";
  /** Turns whose reply was cut at max_tokens (finish_reason=length), including ones that still carried tool calls. */
  lengthTruncations?: number;
  /** End-to-end wall time including tool execution (ms). */
  wallMs?: number;
  error?: { code: string; message: string; httpStatus: number };
  finalContent: string;
  /** Everything the session saw and produced, for the per-session artifact (#9). Never sent to the model. */
  transcript: TranscriptEntry[];
}

/**
 * One entry of a session transcript. Unlike the `messages` sent to the model, it also keeps
 * the reasoning text, a final reply that ended the session (cut off or not) and failed turns.
 */
export type TranscriptEntry =
  | { role: "system" | "user"; content: string; turn?: number; kind?: "truncation_continue" }
  | {
      role: "assistant";
      turn: number;
      content: string;
      reasoning: string;
      tool_calls: { id: string; name: string; arguments: string }[];
      finishReason: string | null;
      model: string | null;
      provider: string | null;
      sessionAction: string | null;
      requestId: string | null;
      decisionId: string | null;
      latencyMs: number;
      ttftMs: number | null;
      usage: { prompt: number | null; completion: number | null; reasoning: number | null };
      retries: number;
    }
  | { role: "tool"; turn: number; tool_call_id: string; name: string; content: string; ms: number }
  | { role: "error"; turn: number; code: string; message: string; httpStatus: number; partialContent?: string; model: string | null; requestId: string | null; retries: number };

const MAX_READ = 20_000;
const MAX_WRITE = 100_000;
const MAX_TOOL_RESULT = 6_000;

function listFiles(root: string, rel: string): string {
  const start = resolveInside(root, rel || ".");
  if (!existsSync(start) || !statSync(start).isDirectory()) return `error: not a directory: ${rel}`;
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (out.length >= 200) return;
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(root, p).replace(/\\/g, "/"));
    }
  };
  walk(start);
  return out.join("\n") || "(empty)";
}

const MAX_SEARCH_FILE = 200_000;
const MAX_MATCHES = 100;

function walkFiles(start: string, max = 500): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (out.length >= max) return;
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(start);
  return out;
}

/** Literal (never regex: a model-supplied pattern runs in the runner process) line search. */
export function searchFiles(root: string, pattern: string, rel: string, ignoreCase: boolean): string {
  if (!pattern || pattern.length > 200) return "error: pattern must be 1-200 characters";
  const start = resolveInside(root, rel || ".");
  if (!existsSync(start) || !statSync(start).isDirectory()) return `error: not a directory: ${rel}`;
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;
  const hits: string[] = [];
  for (const f of walkFiles(start)) {
    if (statSync(f).size > MAX_SEARCH_FILE) continue;
    const lines = readFileSync(f, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < MAX_MATCHES; i++) {
      const line = lines[i]!;
      if ((ignoreCase ? line.toLowerCase() : line).includes(needle)) hits.push(`${relative(root, f).replace(/\\/g, "/")}:${i + 1}: ${line.trim().slice(0, 200)}`);
    }
    if (hits.length >= MAX_MATCHES) break;
  }
  return hits.length ? hits.join("\n") + (hits.length >= MAX_MATCHES ? "\n…(more matches truncated)" : "") : "no matches";
}

export function findTestFiles(root: string): string[] {
  return walkFiles(root)
    .filter((p) => p.endsWith(".test.mjs"))
    .map((p) => relative(root, p).replace(/\\/g, "/"))
    .sort();
}

export async function executeTool(task: BenchTask, root: string, call: ToolCall): Promise<string> {
  let args: Record<string, unknown> = {};
  try {
    args = call.function.arguments.trim() ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
  } catch {
    return "error: arguments are not valid JSON";
  }
  try {
    switch (call.function.name) {
      case "list_files":
        return listFiles(root, typeof args["path"] === "string" ? args["path"] : ".");
      case "read_file": {
        const p = resolveInside(root, String(args["path"] ?? ""));
        if (!existsSync(p) || !statSync(p).isFile()) return `error: no such file: ${String(args["path"])}`;
        const text = readFileSync(p, "utf8");
        return text.length > MAX_READ ? `${text.slice(0, MAX_READ)}\n…(truncated)` : text;
      }
      case "write_file": {
        const p = resolveInside(root, String(args["path"] ?? ""));
        const content = args["content"];
        if (typeof content !== "string") return "error: content must be a string";
        if (content.length > MAX_WRITE) return "error: content too large";
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content);
        return `wrote ${content.length} chars to ${String(args["path"])}`;
      }
      case "search_files":
        if (!task.taskType) return `error: unknown tool ${call.function.name}`;
        return searchFiles(root, String(args["pattern"] ?? ""), typeof args["path"] === "string" ? args["path"] : ".", args["ignore_case"] === true);
      case "run_tests": {
        let files: string[];
        if (task.taskType) {
          // v2: explicit files (validated, confined) or every *.test.mjs in the workspace.
          const req = Array.isArray(args["files"]) ? args["files"].filter((f): f is string => typeof f === "string") : [];
          if (req.length) {
            for (const f of req) {
              const p = resolveInside(root, f);
              if (!/\.test\.mjs$/.test(f)) return `error: not a test file: ${f}`;
              if (!existsSync(p)) return `error: no such file: ${f}`;
            }
            files = req;
          } else files = findTestFiles(root);
          if (!files.length) return "error: no test files found";
        } else {
          if (task.evaluator.type !== "agent_tests") return "error: no tests";
          files = task.evaluator.tests;
        }
        const r = await runNodeTests(root, files);
        const head = r.timedOut ? "TIMED OUT\n" : r.passed ? "ALL TESTS PASSED\n" : `TESTS FAILED (exit ${r.exitCode})\n`;
        const body = r.output.length > MAX_TOOL_RESULT ? `…${r.output.slice(-MAX_TOOL_RESULT)}` : r.output;
        return head + body;
      }
      default:
        return `error: unknown tool ${call.function.name}`;
    }
  } catch (err) {
    return `error: ${(err as Error).message}`;
  }
}

export interface AgentOptions {
  tools?: readonly unknown[];
  system?: string;
  /** Extra request headers for every turn (e.g. X-Routy-Session-ID). */
  headers?: Record<string, string>;
  now?: () => number;
  /**
   * What to do when a reply is cut off at max_tokens with no tool calls (issue #8):
   * "continue" (default) asks the model to carry on, as an interactive agent client would,
   * and counts the turn against maxTurns; this is what lets gateway recovery (a session
   * switching models after a cut-off) show up in results. "end" ends the session as
   * `truncated`: the strict rule the committed 2026-12-07 v2 holdout used.
   */
  onTruncation?: TruncationPolicy;
}

export type TruncationPolicy = "end" | "continue";
export const DEFAULT_TRUNCATION_POLICY: TruncationPolicy = "continue";

export const TRUNCATION_CONTINUE_PROMPT =
  "Your previous reply was cut off at the output token limit before you called a tool or gave a final answer. Continue the task: keep your reasoning brief and make the next tool call.";

export async function runAgent(client: RoutyClient, task: BenchTask, workspace: string, requestBase: Record<string, unknown>, opts: AgentOptions = {}): Promise<AgentOutcome> {
  if (task.kind !== "agent") throw new Error("not an agent task");
  const now = opts.now ?? (() => performance.now());
  const started = now();
  const messages: Record<string, unknown>[] = [
    { role: "system", content: task.system ?? opts.system ?? AGENT_SYSTEM_PROMPT },
    { role: "user", content: task.renderedPrompt },
  ];
  const transcript: TranscriptEntry[] = messages.map((m) => ({ role: m["role"] as "system" | "user", content: m["content"] as string }));
  const turns: AgentTurn[] = [];
  let toolCallCount = 0;
  let lengthTruncations = 0;
  const done = (o: Omit<AgentOutcome, "turns" | "toolCallCount" | "lengthTruncations" | "wallMs" | "transcript">): AgentOutcome => ({
    ...o,
    turns,
    toolCallCount,
    lengthTruncations,
    wallMs: now() - started,
    transcript,
  });
  const maxTurns = agentMaxTurns(task);
  for (let i = 0; i < maxTurns; i++) {
    if (task.timeoutMs !== undefined && now() - started > task.timeoutMs) return done({ endedBy: "timeout", finalContent: "" });
    const offeredTools = opts.tools ?? AGENT_TOOLS;
    const r: ChatResult = await client.chat({ ...requestBase, messages, tools: offeredTools, tool_choice: "auto", max_tokens: task.maxTokens }, opts.headers ?? {});
    // Before the conversation grows: the estimate is of the request that was actually sent.
    const estimate = estimateMissingUsage(r, messages, offeredTools);
    const turn: AgentTurn = {
      ttftMs: r.ttftMs,
      latencyMs: r.latencyMs,
      promptTokens: r.usage?.prompt_tokens ?? null,
      completionTokens: r.usage?.completion_tokens ?? null,
      executedModel: r.executedModel,
      decisionId: r.decisionId,
      requestId: r.requestId,
      finishReason: r.finishReason,
      toolCalls: r.toolCalls.map((c) => c.function.name),
      retries: r.retries,
      provider: r.provider,
      routingMode: r.routingMode,
      sessionAction: r.sessionAction,
      reasoningTokens: r.usage?.reasoning_tokens ?? null,
      ...(estimate ? { estimatedTokens: estimate } : {}),
    };
    turns.push(turn);
    if (r.finishReason === "length") lengthTruncations++;
    const turnNo = i + 1;
    if (!r.ok) {
      transcript.push({
        role: "error",
        turn: turnNo,
        code: r.errorCode ?? "error",
        message: r.errorMessage ?? "",
        httpStatus: r.httpStatus,
        ...(r.content ? { partialContent: r.content } : {}),
        model: r.executedModel,
        requestId: r.requestId,
        retries: r.retries,
      });
      return done({ endedBy: "error", error: { code: r.errorCode ?? "error", message: r.errorMessage ?? "", httpStatus: r.httpStatus }, finalContent: "" });
    }
    transcript.push({
      role: "assistant",
      turn: turnNo,
      content: r.content,
      reasoning: r.reasoning,
      tool_calls: r.toolCalls.map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments })),
      finishReason: r.finishReason,
      model: r.executedModel,
      provider: r.provider,
      sessionAction: r.sessionAction,
      requestId: r.requestId,
      decisionId: r.decisionId,
      latencyMs: r.latencyMs,
      ttftMs: r.ttftMs,
      usage: { prompt: turn.promptTokens, completion: turn.completionTokens, reasoning: turn.reasoningTokens ?? null },
      ...(turn.estimatedTokens ? { estimatedTokens: turn.estimatedTokens } : {}),
      retries: r.retries,
    });
    if (r.toolCalls.length === 0) {
      if (r.finishReason === "length" && (opts.onTruncation ?? DEFAULT_TRUNCATION_POLICY) === "continue") {
        // An assistant message with neither content nor tool calls is rejected by providers: skip it when empty.
        if (r.content) messages.push({ role: "assistant", content: r.content });
        messages.push({ role: "user", content: TRUNCATION_CONTINUE_PROMPT });
        transcript.push({ role: "user", turn: turnNo, content: TRUNCATION_CONTINUE_PROMPT, kind: "truncation_continue" });
        continue;
      }
      return done({ endedBy: r.finishReason === "length" ? "truncated" : "final_answer", finalContent: r.content });
    }
    messages.push({ role: "assistant", content: r.content || null, tool_calls: r.toolCalls });
    const t0 = now();
    for (const call of r.toolCalls) {
      toolCallCount++;
      const c0 = now();
      const result = await executeTool(task, workspace, call);
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
      transcript.push({ role: "tool", turn: turnNo, tool_call_id: call.id, name: call.function.name, content: result, ms: now() - c0 });
    }
    turn.toolMs = now() - t0;
  }
  return done({ endedBy: "max_turns", finalContent: "" });
}
