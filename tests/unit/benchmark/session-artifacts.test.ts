import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  artifactFileName, readSessionArtifact, shouldSaveArtifact, workspaceDiff, writeSessionArtifact, type SessionArtifact,
} from "../../../benchmarks/lib/session-artifacts.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "routy-artifacts-test-"));
  dirs.push(d);
  return d;
};
const put = (root: string, rel: string, content: string | Buffer) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), content);
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("workspaceDiff", () => {
  it("lists added, modified and deleted files with their final content, and nothing unchanged", () => {
    const seed = tmp();
    const ws = tmp();
    for (const root of [seed, ws]) {
      put(root, "README.md", "same");
      put(root, "src/a.mjs", "export const a = 1;\n");
    }
    put(seed, "src/old.mjs", "gone");
    put(ws, "src/a.mjs", "export const a = 2;\n");
    put(ws, "answers.json", '{"x":1}');
    put(ws, ".hidden/notes.txt", "dotfiles count");
    put(ws, "node_modules/pkg/index.js", "ignored");

    expect(workspaceDiff(seed, ws)).toEqual({
      added: { ".hidden/notes.txt": "dotfiles count", "answers.json": '{"x":1}' },
      modified: { "src/a.mjs": "export const a = 2;\n" },
      deleted: ["src/old.mjs"],
      skipped: [],
    });
  });

  it("lists binary and too-large files without storing their content", () => {
    const seed = tmp();
    const ws = tmp();
    put(ws, "blob.bin", Buffer.from([1, 0, 2]));
    put(ws, "big.txt", "x".repeat(50));
    const d = workspaceDiff(seed, ws, { maxFileBytes: 10 });
    expect(d.added).toEqual({});
    expect(d.skipped).toEqual([
      { path: "big.txt", reason: "too_large", bytes: 50 },
      { path: "blob.bin", reason: "binary", bytes: 3 },
    ]);
  });
});

describe("session artifact files", () => {
  it("names are valid on Windows and differ per run and attempt", () => {
    const a = artifactFileName("session:strict/balanced", "d01-repo-inventory", 1, 1);
    expect(a).toBe("session_strict_balanced__d01-repo-inventory__r1-a1.json.gz");
    expect(a).not.toMatch(/[<>:"/\\|?*]/);
    expect(artifactFileName("fixed:nim-laguna-xs", "d01", 1, 2)).not.toBe(artifactFileName("fixed:nim-laguna-xs", "d01", 1, 1));
    expect(artifactFileName("fixed:nim-laguna-xs", "d01", 2, 1)).not.toBe(artifactFileName("fixed:nim-laguna-xs", "d01", 1, 1));
  });

  it("--artifacts: all saves everything, failed saves non-passing sessions, none saves nothing", () => {
    expect(shouldSaveArtifact("all", "passed")).toBe(true);
    expect(shouldSaveArtifact("failed", "passed")).toBe(false);
    for (const s of ["failed", "incomplete", "invalid", "error"]) expect(shouldSaveArtifact("failed", s)).toBe(true);
    expect(shouldSaveArtifact("none", "error")).toBe(false);
  });

  it("round-trips through gzip with local paths redacted (plain and JSON-escaped)", () => {
    const out = tmp();
    const sandbox = join(tmpdir(), "routy-bench-abc", "src", "x.test.mjs");
    const home = join(homedir(), "project", "file.js");
    const artifact: SessionArtifact = {
      version: 1,
      record: { taskId: "d01", status: "failed" },
      request: { base: { model: "auto" }, maxTokens: 100, onTruncation: "end" },
      transcript: [
        { role: "user", content: "hi" },
        { role: "tool", turn: 1, tool_call_id: "c1", name: "run_tests", content: `at ${sandbox}:3:7\nhome ${home}`, ms: 5 },
      ],
      workspace: { added: { "a.txt": "a" }, modified: {}, deleted: [], skipped: [] },
      evaluation: { status: "failed", detail: "tests fail", testOutput: sandbox },
    };
    const rel = writeSessionArtifact(out, artifactFileName("fixed:m", "d01", 1, 1), artifact);
    expect(rel).toBe("sessions/fixed_m__d01__r1-a1.json.gz");

    const raw = gunzipSync(readFileSync(join(out, rel))).toString("utf8");
    expect(raw).not.toContain(JSON.stringify(tmpdir()).slice(1, -1)); // JSON-escaped form
    expect(raw).not.toContain(homedir().split(/[\\/]/).at(-1)!); // no OS user name
    expect(raw).toContain("<tmp>");

    const back = readSessionArtifact(join(out, rel));
    expect(back.workspace).toEqual(artifact.workspace);
    expect(back.transcript[0]).toEqual({ role: "user", content: "hi" });
    expect((back.transcript[1] as { content: string }).content).toMatch(/^at <tmp>[\\/]routy-bench-abc[\\/]src[\\/]x\.test\.mjs:3:7\nhome <home>/);
  });
});
