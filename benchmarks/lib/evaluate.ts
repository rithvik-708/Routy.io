import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createWorkspace, runNodeTests } from "./sandbox.js";
import type { BenchTask, Evaluator } from "./tasks.js";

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
  /** For an "all" evaluator: each sub-evaluator's result, in order (v3 scores phases from these). */
  parts?: EvalResult[];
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
    case "agent_test_generation":
    case "agent_file_json":
    case "agent_files_regex":
    case "all":
      throw new Error("agent tasks are evaluated by the agent runner");
  }
}

/**
 * Evaluate an agent workspace with the task's evaluator. v1 behaviour (agent_tests
 * without hiddenTests) is unchanged: pristine test files are restored and run.
 * Throws only on evaluator/infrastructure faults (the runner records those as eval_error).
 */
export async function evaluateAgentWorkspace(task: BenchTask, workspace: string): Promise<EvalResult> {
  const ev = task.evaluator;
  if (ev.type === "answer" || ev.type === "numeric" || ev.type === "json" || ev.type === "code") throw new Error("not an agent task");
  return evaluateAgent(task, ev, workspace);
}

type AgentEvaluator = Exclude<Evaluator, { type: "answer" | "numeric" | "json" | "code" }>;
type SubEvaluator = Exclude<AgentEvaluator, { type: "all" }>;

async function evaluateAgent(task: BenchTask, ev: AgentEvaluator, workspace: string): Promise<EvalResult> {
  switch (ev.type) {
    case "agent_tests":
      return evalAgentTests(task, ev, workspace);
    case "agent_test_generation":
      return evalTestGeneration(task, ev, workspace);
    case "agent_file_json":
      return evalFileJson(ev, workspace);
    case "agent_files_regex":
      return evalFilesRegex(ev, workspace);
    case "all": {
      const results: EvalResult[] = [];
      for (const sub of ev.evaluators as SubEvaluator[]) results.push(await evaluateAgent(task, sub, workspace));
      const failed = results.filter((r) => r.status !== "passed");
      return {
        status: failed.length ? "failed" : "passed",
        detail: results.map((r, i) => `[${(ev.evaluators[i] as SubEvaluator).type}] ${r.status}: ${r.detail}`).join("; "),
        ...(failed.find((r) => r.testOutput) ? { testOutput: failed.find((r) => r.testOutput)!.testOutput! } : {}),
        parts: results,
      };
    }
  }
}

function copyInto(src: string, dest: string) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

async function evalAgentTests(task: BenchTask, ev: Extract<Evaluator, { type: "agent_tests" }>, workspace: string): Promise<EvalResult> {
  for (const t of ev.tests) copyInto(join(task.dir, "workspace", t), join(workspace, t));
  for (const t of ev.hiddenTests ?? []) copyInto(join(task.dir, "hidden", t), join(workspace, t));
  const files = [...ev.tests, ...(ev.hiddenTests ?? [])];
  const r = await runNodeTests(workspace, files);
  return {
    status: r.passed ? "passed" : "failed",
    detail: r.timedOut ? "tests timed out" : r.passed ? `tests pass${ev.hiddenTests?.length ? ` (incl. ${ev.hiddenTests.length} hidden)` : ""}` : `tests fail (exit ${r.exitCode})`,
    testOutput: r.output.slice(-4000),
  };
}

async function evalTestGeneration(task: BenchTask, ev: Extract<Evaluator, { type: "agent_test_generation" }>, workspace: string): Promise<EvalResult> {
  const missing = ev.testFiles.filter((f) => !existsSync(join(workspace, f)));
  if (missing.length) return { status: "failed", detail: `test file(s) not written: ${missing.join(", ")}` };
  // Fresh workspace = pristine workspace + reference overlay (+ mutant overlay) + ONLY the agent's test files.
  const runAgainst = async (mutant: string | null) => {
    const ws = createWorkspace(join(task.dir, "workspace"));
    try {
      if (existsSync(join(task.dir, "reference"))) cpSync(join(task.dir, "reference"), ws.dir, { recursive: true });
      if (mutant) cpSync(join(task.dir, "mutants", mutant), ws.dir, { recursive: true });
      for (const f of ev.testFiles) copyInto(join(workspace, f), join(ws.dir, f));
      return await runNodeTests(ws.dir, ev.testFiles);
    } finally {
      ws.dispose();
    }
  };
  const ref = await runAgainst(null);
  if (!ref.passed) return { status: "failed", detail: `agent tests fail on the reference implementation${ref.timedOut ? " (timeout)" : ""}`, testOutput: ref.output.slice(-4000) };
  // No syntactic "has test()" check: top-level asserts are valid node --test suites; an empty suite cannot kill mutants.
  const survived: string[] = [];
  for (const m of ev.mutants) if ((await runAgainst(m)).passed) survived.push(m);
  return {
    status: survived.length ? "failed" : "passed",
    detail: survived.length ? `mutants not detected: ${survived.join(", ")} (${ev.mutants.length - survived.length}/${ev.mutants.length} killed)` : `pass on reference; ${ev.mutants.length}/${ev.mutants.length} mutants killed`,
  };
}

function evalFileJson(ev: Extract<Evaluator, { type: "agent_file_json" }>, workspace: string): EvalResult {
  const p = join(workspace, ev.file);
  if (!existsSync(p)) return { status: "invalid", detail: `${ev.file} not written` };
  let obj: unknown;
  try {
    obj = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { status: "invalid", detail: `${ev.file} is not valid JSON` };
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { status: "invalid", detail: `${ev.file} is not a JSON object` };
  const rec = obj as Record<string, unknown>;
  const wrong = Object.entries(ev.expected).filter(([k, v]) => !isDeepStrictEqual(rec[k], v)).map(([k]) => k);
  const extra = ev.allowExtraKeys ? [] : Object.keys(rec).filter((k) => !(k in ev.expected));
  const ok = wrong.length === 0 && extra.length === 0;
  return { status: ok ? "passed" : "failed", detail: ok ? `${ev.file}: all fields match` : `${ev.file} mismatched: ${[...wrong, ...extra.map((k) => `+${k}`)].join(", ")}` };
}

function evalFilesRegex(ev: Extract<Evaluator, { type: "agent_files_regex" }>, workspace: string): EvalResult {
  const problems: string[] = [];
  for (const f of ev.files) {
    const p = join(workspace, f.path);
    if (!existsSync(p)) {
      problems.push(`${f.path} missing`);
      continue;
    }
    const text = readFileSync(p, "utf8").replace(/\r\n/g, "\n");
    for (const re of f.required) if (!new RegExp(re, "m").test(text)) problems.push(`${f.path} lacks /${re}/`);
    for (const re of f.forbidden) if (new RegExp(re, "m").test(text)) problems.push(`${f.path} still has /${re}/`);
  }
  return { status: problems.length ? "failed" : "passed", detail: problems.length ? problems.join("; ").slice(0, 400) : "all file patterns satisfied" };
}
