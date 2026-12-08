import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const BENCH_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const TASKS_ROOT = join(BENCH_ROOT, "tasks");

const relPath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.includes("..") && !p.startsWith("/") && !/^[a-zA-Z]:/.test(p), "relative path inside the task");

const agentTestsSchema = z.object({
  type: z.literal("agent_tests"),
  tests: z.array(relPath).min(1),
  /** v2: test files kept OUTSIDE workspace/ (in the task's hidden/ dir), copied in only at evaluation time. */
  hiddenTests: z.array(relPath).optional(),
  maxTurns: z.number().int().min(1).max(40).default(12),
});

const agentV2Evaluators = [
  /**
   * v2: the agent writes test files. They must pass against the reference
   * implementation and fail against every mutant (workspace + reference + mutants/<name> overlays).
   * Only the agent's test files are taken from its workspace.
   */
  z.object({ type: z.literal("agent_test_generation"), testFiles: z.array(relPath).min(1), mutants: z.array(z.string().regex(/^[\w-]+$/)).min(1) }).strict(),
  /** v2: a JSON answer file written by the agent, compared field by field (deep equality). */
  z.object({ type: z.literal("agent_file_json"), file: relPath, expected: z.record(z.string(), z.unknown()), allowExtraKeys: z.boolean().default(true) }).strict(),
  /** v2: required / forbidden regexes per workspace file (author-written patterns; used for docs tasks). */
  z
    .object({
      type: z.literal("agent_files_regex"),
      files: z.array(z.object({ path: relPath, required: z.array(z.string()).default([]), forbidden: z.array(z.string()).default([]) }).strict()).min(1),
    })
    .strict(),
] as const;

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
  agentTestsSchema,
  ...agentV2Evaluators,
  /** v2: every sub-evaluator must pass. */
  z.object({ type: z.literal("all"), evaluators: z.array(z.discriminatedUnion("type", [agentTestsSchema, ...agentV2Evaluators])).min(2) }).strict(),
]);

export const AGENT_EVALUATOR_TYPES = ["agent_tests", "agent_test_generation", "agent_file_json", "agent_files_regex", "all"] as const;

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
    // ---- v2 (multi-turn agent tasks); all optional so v1 parses unchanged.
    taskType: z
      .enum([
        "repository_exploration",
        "bug_fix",
        "feature_implementation",
        "test_generation",
        "refactoring",
        "debugging",
        "dependency_analysis",
        "documentation_update",
        "multi_file_change",
        "repeated_tool_calls",
      ])
      .optional(),
    complexity: z.enum(["simple", "moderate", "complex"]).optional(),
    expectedTools: z.array(z.string()).optional(),
    /** Wall-clock budget for the whole agent session (model time + tool time). */
    timeoutMs: z.number().int().positive().optional(),
    /** Overrides evaluator.maxTurns. */
    maxTurns: z.number().int().min(1).max(60).optional(),
  })
  .strict()
  .refine((t) => (t.prompt === undefined) !== (t.promptFile === undefined), { message: "exactly one of prompt / promptFile" })
  .refine((t) => (t.kind === "agent") === (AGENT_EVALUATOR_TYPES as readonly string[]).includes(t.evaluator.type), {
    message: "agent tasks use agent evaluators and vice versa",
  });

export type BenchTask = z.infer<typeof taskSchema> & { dir: string; renderedPrompt: string };
export type Evaluator = BenchTask["evaluator"];

/** Agent turn budget: task.maxTurns (v2), else the agent_tests evaluator's maxTurns (v1), else 12. */
export function agentMaxTurns(t: BenchTask): number {
  return t.maxTurns ?? (t.evaluator.type === "agent_tests" ? t.evaluator.maxTurns : 12);
}

const manifestSchema = z
  .object({
    version: z.string().min(1),
    description: z.string(),
    tasks: z.array(z.string()).min(1),
    /**
     * A holdout-only dataset (v4) names the dataset whose dev split stands in for its own: the quality
     * scores derived on that dev split are the ones its holdout runs need.
     */
    devCounterpart: z.string().optional(),
  })
  .strict();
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
