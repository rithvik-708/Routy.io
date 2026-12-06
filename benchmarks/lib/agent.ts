import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ChatResult, RoutyClient, ToolCall } from "./client.js";
import { resolveInside, runNodeTests } from "./sandbox.js";
import type { BenchTask } from "./tasks.js";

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
}

export interface AgentOutcome {
  turns: AgentTurn[];
  toolCallCount: number;
  endedBy: "final_answer" | "max_turns" | "error" | "truncated";
  error?: { code: string; message: string; httpStatus: number };
  finalContent: string;
}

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
      case "run_tests": {
        if (task.evaluator.type !== "agent_tests") return "error: no tests";
        const r = await runNodeTests(root, task.evaluator.tests);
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

export async function runAgent(client: RoutyClient, task: BenchTask, workspace: string, requestBase: Record<string, unknown>): Promise<AgentOutcome> {
  if (task.evaluator.type !== "agent_tests") throw new Error("not an agent task");
  const messages: Record<string, unknown>[] = [
    { role: "system", content: task.system ?? AGENT_SYSTEM_PROMPT },
    { role: "user", content: task.renderedPrompt },
  ];
  const turns: AgentTurn[] = [];
  let toolCallCount = 0;
  for (let i = 0; i < task.evaluator.maxTurns; i++) {
    const r: ChatResult = await client.chat({ ...requestBase, messages, tools: AGENT_TOOLS, tool_choice: "auto", max_tokens: task.maxTokens });
    turns.push({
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
    });
    if (!r.ok) {
      return { turns, toolCallCount, endedBy: "error", error: { code: r.errorCode ?? "error", message: r.errorMessage ?? "", httpStatus: r.httpStatus }, finalContent: "" };
    }
    if (r.toolCalls.length === 0) {
      return { turns, toolCallCount, endedBy: r.finishReason === "length" ? "truncated" : "final_answer", finalContent: r.content };
    }
    messages.push({ role: "assistant", content: r.content || null, tool_calls: r.toolCalls });
    for (const call of r.toolCalls) {
      toolCallCount++;
      messages.push({ role: "tool", tool_call_id: call.id, content: await executeTool(task, workspace, call) });
    }
  }
  return { turns, toolCallCount, endedBy: "max_turns", finalContent: "" };
}
