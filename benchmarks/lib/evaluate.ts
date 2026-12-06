import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createWorkspace, runNodeTests } from "./sandbox.js";
import type { BenchTask } from "./tasks.js";

/**
 * passed     – evaluated and correct
 * failed     – a complete answer that is wrong (or tests fail)
 * invalid    – no evaluable answer (no ANSWER line, no code block, unparsable JSON)
 * incomplete – truncated (finish_reason=length) or the agent hit its turn limit
 * error      – infrastructure failure (HTTP error after retries, routing refusal, timeout)
 */
export type RunStatus = "passed" | "failed" | "invalid" | "incomplete" | "error";

export interface EvalResult {
  status: Exclude<RunStatus, "incomplete" | "error">;
  detail: string;
  testOutput?: string;
}

/** Remove reasoning blocks some models inline into content. */
export function stripReasoning(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*?<\/think>/i, "").trim();
}

/** Text after the LAST "ANSWER:" marker, up to the end of that line. */
export function extractAnswer(text: string): string | undefined {
  const re = /(?:^|\n)[ \t>*_#-]*\**answer\**\s*[:：]\s*\**\s*([^\n]*)/gi;
  let last: string | undefined;
  for (const m of stripReasoning(text).matchAll(re)) last = m[1];
  if (last === undefined) return undefined;
  const v = last.replace(/\*+/g, "").trim();
  return v.length ? v : undefined;
}

export function normalizeAnswer(s: string, caseSensitive = false): string {
  let v = s
    .replace(/[`*_]/g, "")
    .replace(/\\boxed\{([^}]*)\}/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’(\[]+|["'“”‘’)\].!?;:]+$/g, "")
    .trim();
  v = v.replace(/\s*,\s*/g, ", ");
  return caseSensitive ? v : v.toLowerCase();
}

export function parseNumber(s: string): number | undefined {
  const m = s.replace(/,(?=\d{3}\b)/g, "").match(/-?\$?\s*-?\d+(?:\.\d+)?/);
  if (!m) return undefined;
  const n = Number(m[0].replace(/[$\s]/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** Last fenced code block (```js / ```javascript / ```mjs / bare). */
export function extractCode(text: string): string | undefined {
  const blocks = [...stripReasoning(text).matchAll(/```[ \t]*([\w+-]*)[^\n]*\n([\s\S]*?)```/g)];
  const usable = blocks.filter((b) => ["", "js", "javascript", "mjs", "node", "jsx"].includes((b[1] ?? "").toLowerCase()));
  const pick = usable.at(-1) ?? blocks.at(-1);
  return pick?.[2]?.trim() || undefined;
}

/** First balanced JSON object in the reply (fenced block preferred). */
export function extractJson(text: string): unknown {
  const clean = stripReasoning(text);
  const fenced = [...clean.matchAll(/```(?:json)?[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!);
  for (const candidate of [...fenced, clean]) {
    const start = candidate.indexOf("{");
    if (start === -1) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1));
        } catch {
          break;
        }
      }
    }
  }
  return undefined;
}

/** Evaluate a single-turn (chat) task's final content. */
export async function evaluateChat(task: BenchTask, content: string): Promise<EvalResult> {
  const ev = task.evaluator;
  switch (ev.type) {
    case "answer": {
      const a = extractAnswer(content);
      if (a === undefined) return { status: "invalid", detail: "no ANSWER: line" };
      if (ev.match === "regex") {
        const ok = new RegExp(ev.expected, ev.caseSensitive ? "" : "i").test(a.trim());
        return { status: ok ? "passed" : "failed", detail: `answer ${JSON.stringify(a.slice(0, 120))}` };
      }
      const ok = normalizeAnswer(a, ev.caseSensitive) === normalizeAnswer(ev.expected, ev.caseSensitive);
      return { status: ok ? "passed" : "failed", detail: `answer ${JSON.stringify(a.slice(0, 120))}, expected ${JSON.stringify(ev.expected)}` };
    }
    case "numeric": {
      const a = extractAnswer(content);
      if (a === undefined) return { status: "invalid", detail: "no ANSWER: line" };
      const n = parseNumber(a);
      if (n === undefined) return { status: "invalid", detail: `no number in ${JSON.stringify(a.slice(0, 80))}` };
      const ok = Math.abs(n - ev.expected) <= ev.tolerance;
      return { status: ok ? "passed" : "failed", detail: `got ${n}, expected ${ev.expected}` };
    }
    case "json": {
      const obj = extractJson(content);
      if (obj === undefined || typeof obj !== "object" || obj === null || Array.isArray(obj)) return { status: "invalid", detail: "no JSON object" };
      const rec = obj as Record<string, unknown>;
      const wrong = Object.entries(ev.expected).filter(([k, v]) => !isDeepStrictEqual(rec[k], v)).map(([k]) => k);
      const extra = ev.allowExtraKeys ? [] : Object.keys(rec).filter((k) => !(k in ev.expected));
      const ok = wrong.length === 0 && extra.length === 0;
      return { status: ok ? "passed" : "failed", detail: ok ? "all fields match" : `mismatched: ${[...wrong, ...extra.map((k) => `+${k}`)].join(", ")}` };
    }
    case "code": {
      const code = extractCode(content);
      if (!code) return { status: "invalid", detail: "no code block" };
      const ws = createWorkspace();
      try {
        writeFileSync(join(ws.dir, ev.solutionFile), code);
        for (const t of ev.tests) copyFileSync(join(task.dir, t), join(ws.dir, t));
        const r = await runNodeTests(ws.dir, ev.tests);
        return {
          status: r.passed ? "passed" : "failed",
          detail: r.timedOut ? "tests timed out" : r.passed ? "tests pass" : `tests fail (exit ${r.exitCode})`,
          testOutput: r.output.slice(-4000),
        };
      } finally {
        ws.dispose();
      }
    }
    case "agent_tests":
      throw new Error("agent tasks are evaluated by the agent runner");
  }
}

/** Restore pristine test files into an agent workspace and run them. */
export async function evaluateAgentWorkspace(task: BenchTask, workspace: string): Promise<EvalResult> {
  if (task.evaluator.type !== "agent_tests") throw new Error("not an agent task");
  for (const t of task.evaluator.tests) copyFileSync(join(task.dir, "workspace", t), join(workspace, t));
  const r = await runNodeTests(workspace, task.evaluator.tests);
  return {
    status: r.passed ? "passed" : "failed",
    detail: r.timedOut ? "tests timed out" : r.passed ? "tests pass" : `tests fail (exit ${r.exitCode})`,
    testOutput: r.output.slice(-4000),
  };
}
