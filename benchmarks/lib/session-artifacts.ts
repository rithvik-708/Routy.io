import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { TranscriptEntry } from "./agent.js";
import { redactLocalPaths } from "./redact.js";

/**
 * Per-session diagnostics (#9 H-09): the full transcript and the agent's final workspace,
 * one gzip-compressed JSON file per session under <results dir>/sessions/ (gitignored).
 * Written as each session ends, so a long run does not hold them in memory.
 */
export const SESSIONS_DIR = "sessions";
export const ARTIFACT_VERSION = 1;
export const DEFAULT_MAX_FILE_BYTES = 200_000;

export type ArtifactsMode = "all" | "failed" | "none";

export interface WorkspaceDiff {
  /** New files the agent created: path -> final content. */
  added: Record<string, string>;
  /** Seed files whose content changed: path -> final content. */
  modified: Record<string, string>;
  /** Seed files that no longer exist. */
  deleted: string[];
  /** Changed or new files whose content is not stored. */
  skipped: { path: string; reason: "binary" | "too_large"; bytes: number }[];
}

export interface SessionArtifact {
  version: typeof ARTIFACT_VERSION;
  record: unknown;
  request: { base: Record<string, unknown>; maxTokens: number | undefined; onTruncation?: "end" | "continue"; toolset?: "edit" | "write-only" };
  transcript: TranscriptEntry[];
  /** null for single-turn chat tasks; { error } when the snapshot itself failed. */
  workspace: WorkspaceDiff | { error: string } | null;
  evaluation: { status: string; detail: string; testOutput?: string } | null;
}

/** Files under dir (workspace-relative, forward slashes), skipping node_modules. Dotfiles are included. */
function listTree(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p).replace(/\\/g, "/"));
    }
  };
  walk(dir);
  return out.sort();
}

/** What the agent changed relative to the task's seed workspace. Take it BEFORE evaluation, which overwrites test files. */
export function workspaceDiff(seedDir: string, wsDir: string, opts: { maxFileBytes?: number } = {}): WorkspaceDiff {
  const max = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const seed = new Set(listTree(seedDir));
  const diff: WorkspaceDiff = { added: {}, modified: {}, deleted: [], skipped: [] };
  for (const rel of listTree(wsDir)) {
    const abs = join(wsDir, rel);
    const inSeed = seed.has(rel);
    seed.delete(rel);
    const size = statSync(abs).size;
    if (inSeed) {
      const seedPath = join(seedDir, rel);
      if (statSync(seedPath).size === size && readFileSync(seedPath).equals(readFileSync(abs))) continue;
    }
    if (size > max) {
      diff.skipped.push({ path: rel, reason: "too_large", bytes: size });
      continue;
    }
    const buf = readFileSync(abs);
    if (buf.includes(0)) {
      diff.skipped.push({ path: rel, reason: "binary", bytes: size });
      continue;
    }
    (inSeed ? diff.modified : diff.added)[rel] = buf.toString("utf8");
  }
  diff.deleted = [...seed].sort();
  return diff;
}

/** A file name that is valid on Windows too (strategies contain ':' and '/'), unique per attempt. */
export function artifactFileName(strategy: string, taskId: string, run: number, attempt: number): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safe(strategy)}__${safe(taskId)}__r${run}-a${attempt}.json.gz`;
}

export function shouldSaveArtifact(mode: ArtifactsMode, status: string): boolean {
  return mode === "all" || (mode === "failed" && status !== "passed");
}

/** Write one session's artifact with local paths redacted. Returns its path relative to outDir. */
export function writeSessionArtifact(outDir: string, fileName: string, artifact: SessionArtifact): string {
  const dir = join(outDir, SESSIONS_DIR);
  mkdirSync(dir, { recursive: true });
  const json = redactLocalPaths(JSON.stringify(artifact));
  writeFileSync(join(dir, fileName), gzipSync(json));
  return `${SESSIONS_DIR}/${fileName}`;
}

export function readSessionArtifact(path: string): SessionArtifact {
  const raw = readFileSync(path);
  const text = path.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  return JSON.parse(text) as SessionArtifact;
}
