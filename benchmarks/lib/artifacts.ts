import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { redactLocalPaths } from "./redact.js";

/**
 * Per-session debugging artifacts (issue #9): the full transcript of every session, the
 * agent's final workspace and what it changed, and the full evaluation output, so a failed
 * session can be diagnosed after the run.
 *
 *   <result dir>/sessions/<strategy>/<task>/run<N>-a<attempt>/
 *     transcript.jsonl   one event per line, written as the session runs (a crash keeps what happened so far)
 *     workspace/         agent tasks: the files as the agent left them, captured BEFORE evaluation
 *                        (the evaluator copies hidden tests in and restores visible ones)
 *     changes.json       added / modified / deleted files versus the task's seed workspace, and skipped files
 *     changes.patch      unified diff versus the seed workspace (needs git; omitted, and said so, without it)
 *     evaluation.txt     evaluator status, detail and full test output (the run record keeps only a tail)
 *     record.json        the run record as written to runs.jsonl
 *
 * Every text written is passed through redactLocalPaths (sandbox and home paths carry the OS user
 * name). Writing artifacts never fails a run: the first error disables the writer for that session
 * and is reported in the run record.
 */

export const ARTIFACT_POLICIES = ["all", "failed", "none"] as const;
export type ArtifactPolicy = (typeof ARTIFACT_POLICIES)[number];

/** Files larger than this are listed in changes.json but not copied. */
export const MAX_SNAPSHOT_FILE_BYTES = 1_000_000;
/** Stop copying once a snapshot reaches this size (the rest is listed as skipped). */
export const MAX_SNAPSHOT_TOTAL_BYTES = 20_000_000;
/** Never copied: dependency and VCS directories. */
const SKIP_DIRS = new Set(["node_modules", ".git"]);

export type TranscriptEvent =
  | {
      type: "session";
      strategy: string;
      taskId: string;
      run: number;
      attempt: number;
      sessionId: string | null;
      kind: "chat" | "agent";
      request: Record<string, unknown>;
      maxTokens: number | null;
      onTruncation?: string;
    }
  | { type: "message"; role: "system" | "user"; content: string }
  | {
      type: "response";
      turn: number;
      ok: boolean;
      httpStatus: number;
      errorCode?: string | null;
      errorMessage?: string | null;
      content: string;
      reasoning: string;
      toolCalls: Array<{ id: string; name: string; arguments: string }>;
      finishReason: string | null;
      usage: Record<string, unknown> | null;
      ttftMs: number | null;
      latencyMs: number;
      retries: number;
      executedModel: string | null;
      provider: string | null;
      routingMode: string | null;
      decisionId: string | null;
      requestId: string | null;
      sessionAction: string | null;
    }
  | { type: "tool_result"; turn: number; toolCallId: string; name: string; output: string; durationMs: number }
  | { type: "continuation"; turn: number; content: string }
  | { type: "end"; endedBy: string; error?: { code: string; message: string; httpStatus: number } };

/** A transcript event as written: with milliseconds since the session started. */
export type StoredTranscriptEvent = TranscriptEvent & { atMs: number };

export interface FileChange {
  path: string;
  bytes: number;
}

export interface WorkspaceChanges {
  added: FileChange[];
  modified: FileChange[];
  deleted: FileChange[];
  unchanged: number;
  /** Present in the final workspace but not copied (too large, over the total cap, or not a regular file). */
  skipped: Array<{ path: string; reason: string }>;
  copiedBytes: number;
  patch: "written" | "no_changes" | "unavailable";
  patchNote?: string;
}

/** Path segment for a strategy name (fixed:<model>, auto:<strategy>, session:<aff>/<strategy>). */
export const safeSegment = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 100);

/** Artifact directory of one session, relative to the result directory. */
export function sessionArtifactPath(strategy: string, taskId: string, run: number, attempt: number): string {
  return join("sessions", safeSegment(strategy), safeSegment(taskId), `run${run}-a${attempt}`);
}

/**
 * The first attempt number from `first` whose artifact directory under `outDir` does not exist.
 * An attempt that crashed wrote artifacts but no run record, so counting records alone would
 * hand its number (and directory, which SessionArtifacts clears) to the resumed attempt.
 */
export function nextFreeAttempt(outDir: string, strategy: string, taskId: string, run: number, first: number): number {
  let attempt = first;
  while (existsSync(join(outDir, sessionArtifactPath(strategy, taskId, run, attempt)))) attempt++;
  return attempt;
}

export class SessionArtifacts {
  /** The first write error, if any; after it nothing more is written for this session. */
  error: string | null = null;
  private readonly started: number;

  constructor(
    /** Absolute directory of this session's artifacts. */
    readonly dir: string,
    /** The same directory relative to the result directory (stored in the run record). */
    readonly relPath: string,
    private readonly now: () => number = Date.now,
  ) {
    // The same clock as event(): an injected clock must not be mixed with Date.now().
    this.started = this.now();
    this.guard(() => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    });
  }

  /** Append one transcript event (redacted). */
  event(ev: TranscriptEvent): void {
    this.guard(() => appendFileSync(join(this.dir, "transcript.jsonl"), redactLocalPaths(JSON.stringify({ ...ev, atMs: this.now() - this.started })) + "\n"));
  }

  /** Write a text file in the artifact directory (redacted). */
  text(name: string, content: string): void {
    this.guard(() => writeFileSync(join(this.dir, name), redactLocalPaths(content)));
  }

  json(name: string, value: unknown): void {
    this.text(name, JSON.stringify(value, null, 2) + "\n");
  }

  /**
   * Copy the agent's final workspace and record what changed versus the seed workspace.
   * Call before evaluation: the evaluator changes the workspace.
   */
  snapshotWorkspace(seedDir: string, workspaceDir: string): WorkspaceChanges | null {
    let changes: WorkspaceChanges | null = null;
    this.guard(() => {
      changes = snapshotWorkspace(seedDir, workspaceDir, join(this.dir, "workspace"));
      const patch = diffDirectories(seedDir, join(this.dir, "workspace"));
      changes.patch = patch.status;
      if (patch.note) changes.patchNote = patch.note;
      if (patch.status === "written") writeFileSync(join(this.dir, "changes.patch"), redactLocalPaths(patch.text));
      writeFileSync(join(this.dir, "changes.json"), redactLocalPaths(JSON.stringify(changes, null, 2)) + "\n");
    });
    return changes;
  }

  /** Delete everything written for this session (policy "failed" and a passed session), and parents left empty. */
  discard(): void {
    try {
      rmSync(this.dir, { recursive: true, force: true });
      // <task>/ and <strategy>/ directories, while empty; stops at the first non-empty one.
      let parent = dirname(this.dir);
      for (let i = 0; i < 2 && readdirSync(parent).length === 0; i++) {
        rmdirSync(parent);
        parent = dirname(parent);
      }
    } catch {
      /* best effort */
    }
  }

  private guard(fn: () => void): void {
    if (this.error !== null) return;
    try {
      fn();
    } catch (err) {
      this.error = (err as Error).message.slice(0, 300);
    }
  }
}

/** Relative file paths under `root` (forward slashes), skipping dependency and VCS directories. */
function listFiles(root: string): { files: string[]; other: string[] } {
  const files: string[] = [];
  const other: string[] = [];
  if (!existsSync(root)) return { files, other };
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = relative(root, abs).split(sep).join("/");
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(abs);
      } else if (st.isFile()) files.push(rel);
      else other.push(rel); // symlinks, sockets: never followed or copied
    }
  };
  walk(root);
  return { files, other };
}

function safeRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Copy `workspaceDir` into `dest` within the size limits and compare it with `seedDir`. */
export function snapshotWorkspace(
  seedDir: string,
  workspaceDir: string,
  dest: string,
  limits: { maxFileBytes: number; maxTotalBytes: number } = { maxFileBytes: MAX_SNAPSHOT_FILE_BYTES, maxTotalBytes: MAX_SNAPSHOT_TOTAL_BYTES },
): WorkspaceChanges {
  const seed = listFiles(seedDir);
  const final = listFiles(workspaceDir);
  const seedSet = new Set(seed.files);
  const finalSet = new Set(final.files);
  const out: WorkspaceChanges = { added: [], modified: [], deleted: [], unchanged: 0, skipped: [], copiedBytes: 0, patch: "unavailable" };
  for (const p of final.other) out.skipped.push({ path: p, reason: "not a regular file" });
  mkdirSync(dest, { recursive: true });
  for (const rel of final.files) {
    const abs = join(workspaceDir, rel);
    const bytes = statSync(abs).size;
    if (!seedSet.has(rel)) out.added.push({ path: rel, bytes });
    else if (sha256(abs) !== sha256(join(seedDir, rel))) out.modified.push({ path: rel, bytes });
    else out.unchanged++;
    if (bytes > limits.maxFileBytes) {
      out.skipped.push({ path: rel, reason: `larger than ${limits.maxFileBytes} bytes` });
      continue;
    }
    if (out.copiedBytes + bytes > limits.maxTotalBytes) {
      out.skipped.push({ path: rel, reason: `snapshot reached ${limits.maxTotalBytes} bytes` });
      continue;
    }
    const target = join(dest, rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(abs, target);
    out.copiedBytes += bytes;
  }
  for (const rel of seed.files) if (!finalSet.has(rel)) out.deleted.push({ path: rel, bytes: statSync(join(seedDir, rel)).size });
  return out;
}

/**
 * Unified diff of two directories with `git diff --no-index`, with paths shown relative to the
 * directories (a/src/x.mjs, b/src/x.mjs). Files the snapshot skipped show up as deletions;
 * changes.json says why. Without git the patch is omitted and the reason recorded.
 */
export function diffDirectories(seedDir: string, finalDir: string): { status: WorkspaceChanges["patch"]; text: string; note?: string } {
  const r = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-prefix", "--", seedDir, finalDir], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.error) return { status: "unavailable", text: "", note: `git not available: ${r.error.message}` };
  if (r.status === 0) return { status: "no_changes", text: "" };
  if (r.status !== 1) return { status: "unavailable", text: "", note: `git diff failed (exit ${r.status}): ${(r.stderr ?? "").slice(0, 200)}` };
  // --no-prefix prints each path as git resolved it: absolute or without its leading "/", and
  // possibly through a symlinked parent (macOS /var -> /private/var). Rewrite every form of each
  // directory to a/<rel> and b/<rel>, longest first.
  const forms = (dir: string) => {
    const out = new Set<string>();
    for (const d of [dir, safeRealpath(dir)]) {
      const fwd = d.split(sep).join("/");
      out.add(fwd);
      out.add(fwd.replace(/^\/+/, ""));
    }
    return [...out].filter(Boolean);
  };
  const replacements = [...forms(seedDir).map((f) => [f, "a"] as const), ...forms(finalDir).map((f) => [f, "b"] as const)].sort((x, y) => y[0].length - x[0].length);
  let text = r.stdout;
  for (const [form, label] of replacements) text = text.split(`${form}/`).join(`${label}/`);
  return { status: "written", text };
}

/** Total bytes under a directory (for the end-of-run summary). */
export function directoryBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) total += st.size;
    }
  };
  walk(dir);
  return total;
}
