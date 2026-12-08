import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAgent, TRUNCATION_CONTINUE_PROMPT } from "../../../benchmarks/lib/agent.js";
import {
  diffDirectories,
  nextFreeAttempt,
  safeSegment,
  SessionArtifacts,
  sessionArtifactPath,
  snapshotWorkspace,
  type StoredTranscriptEvent,
  type TranscriptEvent,
} from "../../../benchmarks/lib/artifacts.js";
import type { ChatResult, RoutyClient } from "../../../benchmarks/lib/client.js";
import { createWorkspace } from "../../../benchmarks/lib/sandbox.js";
import { loadTasks } from "../../../benchmarks/lib/tasks.js";

// Issue #9 (H-09): transcripts and final workspaces were not saved, so failures could not be diagnosed afterwards.

const dirs: string[] = [];
const tempDir = (name = "routy-artifacts-test-") => {
  const d = mkdtempSync(join(tmpdir(), name));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const write = (root: string, rel: string, text: string) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const readTranscript = (dir: string): StoredTranscriptEvent[] =>
  readFileSync(join(dir, "transcript.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as StoredTranscriptEvent);

describe("artifact paths", () => {
  it("are relative, one directory per strategy, task, run and attempt, with safe segments", () => {
    expect(sessionArtifactPath("session:adaptive/balanced", "h08-config-env-docs", 2, 1)).toBe(join("sessions", "session_adaptive_balanced", "h08-config-env-docs", "run2-a1"));
    expect(sessionArtifactPath("fixed:nim-minimax-m3.1-flash", "h08", 1, 3)).toBe(join("sessions", "fixed_nim-minimax-m3.1-flash", "h08", "run1-a3"));
    expect(safeSegment("../../etc")).toBe(".._.._etc".replace(/\//g, "_"));
    expect(safeSegment("a".repeat(300))).toHaveLength(100);
  });
});

describe("SessionArtifacts", () => {
  it("writes one redacted transcript event per line, with the time since the session started", () => {
    let t = 1_000;
    const dir = join(tempDir(), "s");
    const art = new SessionArtifacts(dir, "sessions/x", () => t);
    art.event({ type: "message", role: "user", content: `see ${join(homedir(), "secret-project", "a.mjs")}` });
    t = 1_250;
    art.event({ type: "tool_result", turn: 1, toolCallId: "c1", name: "read_file", output: `${join(tmpdir(), "routy-bench-abc", "src", "x.mjs")}: ok`, durationMs: 3 });
    const events = readTranscript(dir);
    expect(events.map((e) => e.type)).toEqual(["message", "tool_result"]);
    expect(events[1]!.atMs).toBeGreaterThanOrEqual(events[0]!.atMs);
    const raw = readFileSync(join(dir, "transcript.jsonl"), "utf8");
    expect(raw).not.toContain(homedir());
    expect(raw).toContain("<home>");
    expect(raw).toContain("<tmp>");
    expect(art.error).toBeNull();
  });

  it("starts from an empty directory (a re-run attempt never mixes in old files)", () => {
    const dir = join(tempDir(), "s");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stale.txt"), "old");
    new SessionArtifacts(dir, "sessions/x");
    expect(existsSync(join(dir, "stale.txt"))).toBe(false);
  });

  it("a resumed attempt never reuses the directory of an attempt that crashed before its record", () => {
    const out = tempDir();
    expect(nextFreeAttempt(out, "auto:balanced", "t1", 1, 1)).toBe(1);
    // Attempt 1 crashed: its transcript is on disk, but runs.jsonl has no record of it.
    const crashed = join(out, sessionArtifactPath("auto:balanced", "t1", 1, 1));
    mkdirSync(crashed, { recursive: true });
    writeFileSync(join(crashed, "transcript.jsonl"), "{}\n");
    expect(nextFreeAttempt(out, "auto:balanced", "t1", 1, 1)).toBe(2);
    expect(nextFreeAttempt(out, "auto:balanced", "t1", 2, 1)).toBe(1);
    expect(existsSync(join(crashed, "transcript.jsonl"))).toBe(true);
  });

  it("measures atMs with the injected clock", () => {
    let t = 5_000;
    const dir = join(tempDir(), "s");
    const art = new SessionArtifacts(dir, "sessions/x", () => t);
    t = 5_250;
    art.event({ type: "end", endedBy: "final_answer" });
    const ev = JSON.parse(readFileSync(join(dir, "transcript.jsonl"), "utf8").trim()) as StoredTranscriptEvent;
    expect(ev.atMs).toBe(250);
  });

  it("never throws: the first error disables the writer and is kept for the run record", () => {
    const blocker = join(tempDir(), "not-a-dir");
    writeFileSync(blocker, "file in the way");
    const art = new SessionArtifacts(join(blocker, "s"), "sessions/x");
    expect(art.error).toMatch(/./);
    expect(() => art.event({ type: "end", endedBy: "final_answer" })).not.toThrow();
    expect(() => art.text("evaluation.txt", "x")).not.toThrow();
    expect(art.snapshotWorkspace(tempDir(), tempDir())).toBeNull();
  });

  it("discard removes everything written for the session, and the task and strategy directories it leaves empty", () => {
    const root = tempDir();
    const art = new SessionArtifacts(join(root, "sessions", "fixed_m", "t1", "run1-a1"), "sessions/fixed_m/t1/run1-a1");
    const kept = new SessionArtifacts(join(root, "sessions", "fixed_m", "t2", "run1-a1"), "sessions/fixed_m/t2/run1-a1");
    art.text("evaluation.txt", "status: passed");
    kept.text("evaluation.txt", "status: failed");
    art.discard();
    expect(existsSync(join(root, "sessions", "fixed_m", "t1"))).toBe(false);
    expect(existsSync(join(root, "sessions", "fixed_m", "t2", "run1-a1", "evaluation.txt"))).toBe(true);
    kept.discard();
    expect(existsSync(join(root, "sessions", "fixed_m"))).toBe(false);
    expect(existsSync(join(root, "sessions"))).toBe(true); // never above <strategy>/
  });
});

describe("workspace snapshot", () => {
  const seedAndFinal = () => {
    const seed = tempDir();
    const final = tempDir();
    write(seed, "src/a.mjs", "export const a = 1;\n");
    write(seed, "src/b.mjs", "export const b = 2;\n");
    write(seed, "README.md", "# demo\n");
    write(final, "src/a.mjs", "export const a = 42;\n"); // modified
    write(final, "README.md", "# demo\n"); // unchanged
    write(final, "src/c.mjs", "export const c = 3;\n"); // added; src/b.mjs deleted
    write(final, "node_modules/dep/index.js", "module.exports = 1;\n"); // never copied
    return { seed, final };
  };

  it("copies the final files and lists what was added, modified and deleted", () => {
    const { seed, final } = seedAndFinal();
    const dest = join(tempDir(), "workspace");
    const c = snapshotWorkspace(seed, final, dest);
    expect(c.added.map((f) => f.path)).toEqual(["src/c.mjs"]);
    expect(c.modified.map((f) => f.path)).toEqual(["src/a.mjs"]);
    expect(c.deleted.map((f) => f.path)).toEqual(["src/b.mjs"]);
    expect(c.unchanged).toBe(1);
    expect(readFileSync(join(dest, "src/a.mjs"), "utf8")).toBe("export const a = 42;\n");
    expect(existsSync(join(dest, "README.md"))).toBe(true);
    expect(existsSync(join(dest, "node_modules"))).toBe(false);
  });

  it("lists files it does not copy: too large, over the total cap, or not regular files", () => {
    const seed = tempDir();
    const final = tempDir();
    write(final, "big.txt", "x".repeat(2_000));
    write(final, "a.txt", "x".repeat(600));
    write(final, "b.txt", "x".repeat(600));
    symlinkSync(join(final, "a.txt"), join(final, "link.txt"));
    const dest = join(tempDir(), "workspace");
    const c = snapshotWorkspace(seed, final, dest, { maxFileBytes: 1_000, maxTotalBytes: 1_000 });
    expect(c.skipped).toEqual([
      { path: "link.txt", reason: "not a regular file" },
      { path: "b.txt", reason: "snapshot reached 1000 bytes" },
      { path: "big.txt", reason: "larger than 1000 bytes" },
    ]);
    expect(c.copiedBytes).toBe(600);
    expect(existsSync(join(dest, "link.txt"))).toBe(false);
  });

  it("writes a patch with paths relative to the workspace, never absolute ones", () => {
    const { seed, final } = seedAndFinal();
    const dest = join(tempDir(), "workspace");
    snapshotWorkspace(seed, final, dest);
    const d = diffDirectories(seed, dest);
    expect(d.status).toBe("written");
    expect(d.text).toContain("a/src/a.mjs");
    expect(d.text).toContain("b/src/a.mjs");
    expect(d.text).toContain("+export const a = 42;");
    expect(d.text).toContain("-export const b = 2;");
    expect(d.text).not.toContain(seed);
    expect(d.text).not.toContain(dest);
  });

  it("reports no changes for an untouched workspace", () => {
    const seed = tempDir();
    write(seed, "src/a.mjs", "x\n");
    const dest = join(tempDir(), "workspace");
    snapshotWorkspace(seed, seed, dest);
    expect(diffDirectories(seed, dest).status).toBe("no_changes");
  });

  it("SessionArtifacts.snapshotWorkspace writes workspace/, changes.json and changes.patch", () => {
    const { seed, final } = seedAndFinal();
    const dir = join(tempDir(), "s");
    const art = new SessionArtifacts(dir, "sessions/x");
    const c = art.snapshotWorkspace(seed, final);
    expect(c).toMatchObject({ patch: "written", unchanged: 1 });
    expect(JSON.parse(readFileSync(join(dir, "changes.json"), "utf8"))).toMatchObject({ added: [{ path: "src/c.mjs" }], patch: "written" });
    expect(readFileSync(join(dir, "changes.patch"), "utf8")).toContain("b/src/c.mjs");
    expect(readFileSync(join(dir, "workspace", "src", "c.mjs"), "utf8")).toBe("export const c = 3;\n");
  });
});

describe("agent transcript (runAgent onEvent)", () => {
  const task = loadTasks("v2").find((t) => t.id === "d01-repo-inventory")!;
  const res = (over: Partial<ChatResult>): ChatResult => ({
    ok: true, httpStatus: 200, content: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: null, ttftMs: 5, latencyMs: 20, retries: 0,
    requestId: "req_1", executedModel: "nim-minimax-m3.1-flash", provider: "nvidia-nim", routingMode: "intelligent", decisionId: "rd_1", sessionAction: "retain", sessionId: null, ...over,
  });
  const scripted = (replies: ChatResult[]) => ({ chat: async () => replies.shift() ?? res({ content: "done" }) }) as unknown as RoutyClient;
  const listCall = { id: "c1", type: "function" as const, function: { name: "list_files", arguments: '{"path":"."}' } };

  it("records prompts, every response with its reasoning and routing ids, every tool result, and the end", async () => {
    const ws = createWorkspace(join(task.dir, "workspace"));
    const events: TranscriptEvent[] = [];
    try {
      const client = scripted([
        res({ toolCalls: [listCall], finishReason: "tool_calls", reasoning: "Let me look around.", usage: { prompt_tokens: 100, completion_tokens: 20 } }),
        res({ content: "All done.", reasoning: "Finished." }),
      ]);
      const out = await runAgent(client, task, ws.dir, { model: "auto" }, { onEvent: (e) => events.push(e) });
      expect(out.endedBy).toBe("final_answer");
    } finally {
      ws.dispose();
    }
    expect(events.map((e) => e.type)).toEqual(["message", "message", "response", "tool_result", "response", "end"]);
    expect(events[0]).toMatchObject({ role: "system" });
    expect(events[1]).toMatchObject({ role: "user", content: task.renderedPrompt });
    expect(events[2]).toMatchObject({
      turn: 1,
      reasoning: "Let me look around.",
      toolCalls: [{ id: "c1", name: "list_files", arguments: '{"path":"."}' }],
      finishReason: "tool_calls",
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      executedModel: "nim-minimax-m3.1-flash",
      decisionId: "rd_1",
      requestId: "req_1",
      sessionAction: "retain",
    });
    expect(events[3]).toMatchObject({ type: "tool_result", turn: 1, toolCallId: "c1", name: "list_files" });
    expect((events[3] as { output: string }).output).toContain("src");
    expect(events[4]).toMatchObject({ turn: 2, content: "All done.", reasoning: "Finished." });
    expect(events[5]).toEqual({ type: "end", endedBy: "final_answer" });
  });

  it("records continuation prompts after a cut-off, and errors", async () => {
    const ws = createWorkspace(join(task.dir, "workspace"));
    const events: TranscriptEvent[] = [];
    try {
      const client = scripted([res({ finishReason: "length", reasoning: "thinking…" }), res({ ok: false, httpStatus: 504, errorCode: "provider_timeout", errorMessage: "slow" })]);
      await runAgent(client, task, ws.dir, { model: "auto" }, { onTruncation: "continue", onEvent: (e) => events.push(e) });
    } finally {
      ws.dispose();
    }
    expect(events.map((e) => e.type)).toEqual(["message", "message", "response", "continuation", "response", "end"]);
    expect(events[3]).toEqual({ type: "continuation", turn: 1, content: TRUNCATION_CONTINUE_PROMPT });
    expect(events[4]).toMatchObject({ ok: false, httpStatus: 504, errorCode: "provider_timeout" });
    expect(events[5]).toMatchObject({ type: "end", endedBy: "error", error: { code: "provider_timeout" } });
  });

  it("works end to end with SessionArtifacts: transcript on disk and the agent's workspace before evaluation", async () => {
    const ws = createWorkspace(join(task.dir, "workspace"));
    const dir = join(tempDir(), "s");
    const art = new SessionArtifacts(dir, "sessions/x");
    try {
      const writeCall = { id: "w1", type: "function" as const, function: { name: "write_file", arguments: JSON.stringify({ path: "answers.json", content: '{"retries":3}' }) } };
      const client = scripted([res({ toolCalls: [writeCall], finishReason: "tool_calls" }), res({ content: "done" })]);
      await runAgent(client, task, ws.dir, { model: "auto" }, { onEvent: (e) => art.event(e) });
      art.snapshotWorkspace(join(task.dir, "workspace"), ws.dir);
    } finally {
      ws.dispose();
    }
    expect(readTranscript(dir).map((e) => e.type)).toEqual(["message", "message", "response", "tool_result", "response", "end"]);
    expect(readFileSync(join(dir, "workspace", "answers.json"), "utf8")).toBe('{"retries":3}');
    expect(JSON.parse(readFileSync(join(dir, "changes.json"), "utf8")).added).toEqual([{ path: "answers.json", bytes: 13 }]);
    expect(art.error).toBeNull();
  });
});
