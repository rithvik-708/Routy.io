import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const BENCH_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const TASKS_ROOT = join(BENCH_ROOT, "tasks");

const evaluatorSchema = z.discriminatedUnion("type", [
  /** Text after the last "ANSWER:" marker, compared after normalisation (or as a regex). */
  z.object({
    type: z.literal("answer"),
    match: z.enum(["normalized", "regex"]),
    expected: z.string().min(1),
    /** normalized: lower-case, collapse whitespace, strip surrounding punctuation/quotes/markdown. */
    caseSensitive: z.boolean().default(false),
  }),
  z.object({ type: z.literal("numeric"), expected: z.number(), tolerance: z.number().nonnegative().default(0) }),
  /** First JSON object in the reply (fenced or bare) must contain every expected key/value (deep equality). */
  z.object({ type: z.literal("json"), expected: z.record(z.string(), z.unknown()), allowExtraKeys: z.boolean().default(true) }),
  /** Last fenced code block is written to `solutionFile`; the task's test files are then run with node --test. */
  z.object({ type: z.literal("code"), solutionFile: z.string().regex(/^[\w.-]+\.mjs$/), tests: z.array(z.string().regex(/^[\w.-]+\.test\.mjs$/)).min(1) }),
  /** Agent edits a copy of workspace/; pristine copies of `tests` are restored and run at the end. */
  z.object({ type: z.literal("agent_tests"), tests: z.array(z.string().min(1)).min(1), maxTurns: z.number().int().min(1).max(40).default(12) }),
]);

export const taskSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    split: z.enum(["dev", "holdout"]),
    /** Author's label (what the task is meant to exercise). Routy's classifier may disagree; both are reported. */
    category: z.enum([
      "simple_qa",
      "general_reasoning",
      "mathematics",
      "code_generation",
      "code_debugging",
      "code_review",
      "structured_output",
      "tool_orchestration",
      "long_context",
    ]),
    kind: z.enum(["chat", "agent"]),
    description: z.string().min(1),
    system: z.string().optional(),
    /** Inline prompt, or a file in the task directory. `{{file:name}}` is replaced by that file's content. */
    prompt: z.string().optional(),
    promptFile: z.string().optional(),
    maxTokens: z.number().int().positive().default(8192),
    evaluator: evaluatorSchema,
  })
  .strict()
  .refine((t) => (t.prompt === undefined) !== (t.promptFile === undefined), { message: "exactly one of prompt / promptFile" })
  .refine((t) => (t.kind === "agent") === (t.evaluator.type === "agent_tests"), { message: "agent tasks use agent_tests and vice versa" });

export type BenchTask = z.infer<typeof taskSchema> & { dir: string; renderedPrompt: string };
export type Evaluator = BenchTask["evaluator"];

const manifestSchema = z.object({ version: z.string().min(1), description: z.string(), tasks: z.array(z.string()).min(1) }).strict();
export type Manifest = z.infer<typeof manifestSchema>;

export function loadManifest(version = "v1"): Manifest {
  return manifestSchema.parse(JSON.parse(readFileSync(join(TASKS_ROOT, version, "manifest.json"), "utf8")));
}

export function loadTasks(version = "v1"): BenchTask[] {
  const manifest = loadManifest(version);
  const base = join(TASKS_ROOT, version);
  const onDisk = readdirSync(base).filter((d) => statSync(join(base, d)).isDirectory() && existsSync(join(base, d, "task.json")));
  const missing = onDisk.filter((d) => !manifest.tasks.includes(d));
  if (missing.length) throw new Error(`task directories not listed in manifest: ${missing.join(", ")}`);
  return manifest.tasks.map((id) => {
    const dir = join(base, id);
    const raw = taskSchema.parse(JSON.parse(readFileSync(join(dir, "task.json"), "utf8")));
    if (raw.id !== id) throw new Error(`task id ${raw.id} does not match directory ${id}`);
    const template = raw.prompt ?? readFileSync(join(dir, raw.promptFile!), "utf8");
    const renderedPrompt = template.replace(/\{\{file:([\w./-]+)\}\}/g, (_m, name: string) => {
      if (name.includes("..")) throw new Error(`bad include ${name}`);
      return readFileSync(join(dir, name), "utf8").replace(/\r\n/g, "\n");
    });
    return { ...raw, dir, renderedPrompt };
  });
}
