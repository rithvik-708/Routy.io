import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGENT_SYSTEM_PROMPT_V2,
  AGENT_SYSTEM_PROMPT_V2_EDIT,
  AGENT_TOOLS,
  AGENT_TOOLS_V2,
  AGENT_TOOLS_V2_EDIT,
  DEFAULT_TOOLSET,
  executeTool,
  occurrences,
  runAgent,
  toolNames,
  v2Toolset,
} from "../../../benchmarks/lib/agent.js";
import type { ChatResult, RoutyClient } from "../../../benchmarks/lib/client.js";
import { qualityToolsetConflict, toolsetConflict } from "../../../benchmarks/lib/report-v2.js";
import { parseRoutingConfig } from "../../../src/core/routing/routing.config.js";
import { QualityStore, qualityScoresFileSchema } from "../../../src/core/routing/quality/quality-store.js";
import { renderReport, summarize, type ReportMeta, type RunRecord } from "../../../benchmarks/lib/report.js";
import { createWorkspace } from "../../../benchmarks/lib/sandbox.js";
import { loadTasks } from "../../../benchmarks/lib/tasks.js";

// Issue #10 (H-10): write_file replaces the whole file, which punishes small edits.

const v2 = loadTasks("v2");
const v1 = loadTasks("v1");
const task = v2.find((t) => t.id === "h08-config-env-docs")!;

function withWorkspace<T>(fn: (dir: string, call: (name: string, args: unknown, offered?: ReadonlySet<string>) => Promise<string>) => Promise<T>) {
  const ws = createWorkspace(join(task.dir, "workspace"));
  const call = (name: string, args: unknown, offered?: ReadonlySet<string>) =>
    executeTool(task, ws.dir, { id: "c", type: "function", function: { name, arguments: JSON.stringify(args) } }, offered);
  return fn(ws.dir, call).finally(() => ws.dispose());
}

describe("tool sets", () => {
  it("edit is the default and adds edit_file; write-only is the committed results' tool set, byte for byte", () => {
    expect(DEFAULT_TOOLSET).toBe("edit");
    expect(AGENT_TOOLS_V2_EDIT.map((t) => t.function.name)).toEqual(["list_files", "read_file", "write_file", "edit_file", "search_files", "run_tests"]);
    expect(v2Toolset("write-only")).toEqual({ tools: AGENT_TOOLS_V2, system: AGENT_SYSTEM_PROMPT_V2 });
    expect(v2Toolset("edit")).toEqual({ tools: AGENT_TOOLS_V2_EDIT, system: AGENT_SYSTEM_PROMPT_V2_EDIT });
    expect(AGENT_TOOLS_V2.map((t) => t.function.name)).toEqual(["list_files", "read_file", "write_file", "search_files", "run_tests"]);
    expect(AGENT_SYSTEM_PROMPT_V2_EDIT).toContain("edit_file");
    expect(AGENT_SYSTEM_PROMPT_V2).not.toContain("edit_file");
  });
});

describe("edit_file", () => {
  it("replaces one exact occurrence and leaves the rest of the file untouched", () =>
    withWorkspace(async (dir, call) => {
      const before = readFileSync(join(dir, ".env.example"), "utf8");
      const last = before.trimEnd().split("\n").at(-1)!;
      const out = await call("edit_file", { path: ".env.example", old_text: last, new_text: `${last}\nCACHE_TTL_SECONDS=300` });
      expect(out).toMatch(/^replaced 1 occurrence in \.env\.example \(\d+ chars now\)$/);
      const after = readFileSync(join(dir, ".env.example"), "utf8");
      expect(after).toBe(before.replace(last, `${last}\nCACHE_TTL_SECONDS=300`));
    }));

  it("changes nothing and says why when the text is missing or ambiguous", () =>
    withWorkspace(async (dir, call) => {
      const before = readFileSync(join(dir, "README.md"), "utf8");
      expect(await call("edit_file", { path: "README.md", old_text: "no such text anywhere", new_text: "x" })).toMatch(/^error: old_text not found in README\.md; no change made/);
      const common = "|"; // the env-var table has many
      expect(await call("edit_file", { path: "README.md", old_text: common, new_text: "!" })).toMatch(/^error: old_text occurs \d+ times in README\.md; no change made\. Include more surrounding text/);
      expect(readFileSync(join(dir, "README.md"), "utf8")).toBe(before);
    }));

  it("counts overlapping matches: text that matches twice is ambiguous even when the matches overlap", () => {
    expect(occurrences("aaa", "aa")).toBe(2);
    expect(occurrences("a----b", "---")).toBe(2);
    expect(occurrences("abc", "abc")).toBe(1);
    expect(occurrences("x".repeat(5_000), "x")).toBe(1_000);
  });

  it("refuses an overlapping ambiguous match and leaves the file as it was", () =>
    withWorkspace(async (dir, call) => {
      writeFileSync(join(dir, "table.md"), "| a |\n|----|\n");
      expect(await call("edit_file", { path: "table.md", old_text: "---", new_text: "=" })).toMatch(/^error: old_text occurs 2 times in table\.md; no change made/);
      expect(readFileSync(join(dir, "table.md"), "utf8")).toBe("| a |\n|----|\n");
    }));

  it("reports a capped count as a lower bound", () =>
    withWorkspace(async (dir, call) => {
      writeFileSync(join(dir, "many.txt"), "x".repeat(2_000));
      expect(await call("edit_file", { path: "many.txt", old_text: "x", new_text: "y" })).toMatch(/^error: old_text occurs at least 1000 times/);
    }));

  it("can shrink a file that is already over the write limit", () =>
    withWorkspace(async (dir, call) => {
      writeFileSync(join(dir, "big.txt"), "keep\n" + "y".repeat(120_000) + "\ndrop me\n");
      expect(await call("edit_file", { path: "big.txt", old_text: "\ndrop me", new_text: "" })).toMatch(/^replaced 1 occurrence/);
      expect(await call("edit_file", { path: "big.txt", old_text: "keep", new_text: "keep more" })).toMatch(/^error: resulting file too large/);
    }));

  it("keeps replacement text literal ($& and friends are not patterns)", () =>
    withWorkspace(async (dir, call) => {
      const before = readFileSync(join(dir, ".env.example"), "utf8");
      const last = before.trimEnd().split("\n").at(-1)!;
      await call("edit_file", { path: ".env.example", old_text: last, new_text: "A=$&$1$$" });
      expect(readFileSync(join(dir, ".env.example"), "utf8")).toContain("A=$&$1$$");
    }));

  it("validates its arguments and stays inside the workspace", () =>
    withWorkspace(async (_dir, call) => {
      expect(await call("edit_file", { path: "missing.md", old_text: "a", new_text: "b" })).toBe("error: no such file: missing.md (use write_file to create it)");
      expect(await call("edit_file", { path: "README.md", old_text: "", new_text: "b" })).toMatch(/^error: old_text must not be empty/);
      expect(await call("edit_file", { path: "README.md", old_text: 1, new_text: "b" })).toBe("error: old_text and new_text must be strings");
      expect(await call("edit_file", { path: "../outside.md", old_text: "a", new_text: "b" })).toMatch(/^error: path escapes the workspace/);
      expect(await call("edit_file", { path: "/etc/hosts", old_text: "a", new_text: "b" })).toMatch(/^error: absolute paths are not allowed/);
    }));

  it("is not available to v1 tasks (v1 keeps its original tools)", async () => {
    const v1Agent = v1.find((t) => t.kind === "agent")!;
    const ws = createWorkspace(join(v1Agent.dir, "workspace"));
    try {
      const out = await executeTool(v1Agent, ws.dir, { id: "c", type: "function", function: { name: "edit_file", arguments: '{"path":"x","old_text":"a","new_text":"b"}' } });
      expect(out).toBe("error: unknown tool edit_file");
    } finally {
      ws.dispose();
    }
  });
});

describe("only offered tools run", () => {
  it("a tool outside the offered set is unknown, even if the harness implements it", () =>
    withWorkspace(async (dir, call) => {
      const before = readFileSync(join(dir, "README.md"), "utf8");
      const writeOnly = toolNames(AGENT_TOOLS_V2);
      expect(await call("edit_file", { path: "README.md", old_text: before.slice(0, 20), new_text: "x" }, writeOnly)).toBe("error: unknown tool edit_file");
      expect(readFileSync(join(dir, "README.md"), "utf8")).toBe(before);
      expect(await call("list_files", {}, writeOnly)).toContain("README.md");
    }));

  it("runAgent enforces the tool set it offers", async () => {
    const res = (over: Partial<ChatResult>): ChatResult => ({
      ok: true, httpStatus: 200, content: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: null, ttftMs: 1, latencyMs: 1, retries: 0,
      requestId: null, executedModel: "m", provider: "p", routingMode: "fixed", decisionId: null, sessionAction: null, sessionId: null, ...over,
    });
    const editCall = { id: "e1", type: "function" as const, function: { name: "edit_file", arguments: JSON.stringify({ path: "README.md", old_text: "#", new_text: "!" }) } };
    for (const toolset of ["write-only", "edit"] as const) {
      const sent: Array<Array<Record<string, unknown>>> = [];
      const replies = [res({ toolCalls: [editCall], finishReason: "tool_calls" }), res({ content: "done" })];
      const client = { chat: async (b: { messages: Array<Record<string, unknown>>; tools: unknown[] }) => (sent.push(structuredClone(b.messages)), replies.shift()!) } as unknown as RoutyClient;
      const ws = createWorkspace(join(task.dir, "workspace"));
      try {
        const { tools, system } = v2Toolset(toolset);
        await runAgent(client, task, ws.dir, { model: "m" }, { tools, system });
        const toolMsg = sent[1]!.find((m) => m["role"] === "tool")!;
        if (toolset === "write-only") expect(toolMsg["content"]).toBe("error: unknown tool edit_file");
        else expect(String(toolMsg["content"])).toMatch(/^(replaced 1 occurrence|error: old_text occurs)/);
        expect(sent[0]![0]).toEqual({ role: "system", content: system });
      } finally {
        ws.dispose();
      }
    }
    expect(AGENT_TOOLS.map((t) => t.function.name)).not.toContain("edit_file");
  });
});

describe("tool set recorded and enforced per result directory", () => {
  const rec = (toolset?: RunRecord["toolset"]): RunRecord => ({
    strategy: "A", taskId: "t1", split: "dev", category: "code_generation", routedCategory: null, routedComplexity: null, run: 1, status: "passed", detail: "",
    modelPerTurn: ["m"], decisionIds: [], requestIds: [], turns: 1, toolCalls: 0, retries: 0, ttftMs: 1, latencyMs: 1,
    inputTokens: 1, outputTokens: 1, reasoningTokens: null, costUsd: null, costKnown: false, finishReason: "stop", startedAt: "", ...(toolset ? { toolset } : {}),
  });

  it("refuses to resume with a different tool set; older records used write-only", () => {
    expect(toolsetConflict([rec("edit")], "edit")).toBeNull();
    expect(toolsetConflict([], "edit")).toBeNull();
    expect(toolsetConflict([rec("edit")], "write-only")).toMatch(/used --toolset edit, but this run uses write-only/);
    expect(toolsetConflict([rec()], "edit")).toMatch(/used --toolset write-only/);
    expect(toolsetConflict([rec()], "write-only")).toBeNull();
  });

  it("a holdout must not use quality scores from the other tool set", () => {
    expect(qualityToolsetConflict({ datasetVersion: "v1+v2", toolsets: { v2: "edit" } }, "v2", "edit")).toBeNull();
    expect(qualityToolsetConflict({ datasetVersion: "v1+v2", toolsets: { v2: "edit" } }, "v2", "write-only")).toBe("edit");
    // Written before tool sets were recorded: the counts came from write-only runs.
    expect(qualityToolsetConflict({ datasetVersion: "v1+v2" }, "v2", "edit")).toBe("write-only");
    expect(qualityToolsetConflict({ datasetVersion: "v1+v2" }, "v2", "write-only")).toBeNull();
    // No scores for this dataset: nothing to compare (the loaded-scores check covers that case).
    expect(qualityToolsetConflict({ datasetVersion: "v1" }, "v2", "edit")).toBeNull();
    expect(qualityToolsetConflict(null, "v2", "edit")).toBeNull();
  });

  it("the gateway reports the tool sets of the scores it loaded, and rejects unknown ones", () => {
    const base = { version: "1", generatedAt: "t", source: "benchmark_dev", datasetVersion: "v1+v2", split: "dev", models: {} } as const;
    const cfg = parseRoutingConfig({});
    expect(new QualityStore(qualityScoresFileSchema.parse({ ...base, toolsets: { v2: "edit" } }), cfg.quality, cfg.models).toolsets).toEqual({ v2: "edit" });
    expect(new QualityStore(qualityScoresFileSchema.parse(base), cfg.quality, cfg.models).toolsets).toEqual({});
    expect(new QualityStore(null, cfg.quality, cfg.models).toolsets).toBeNull();
    expect(qualityScoresFileSchema.safeParse({ ...base, toolsets: { v2: "edits" } }).success).toBe(false);
  });

  it("the report header states the tool set", () => {
    const meta = {
      datasetVersion: "v2", split: "dev", runs: 1, startedAt: "a", finishedAt: "b", gitSha: "s", gitDirty: false, configHashes: {},
      qualityScores: { present: false, datasetVersion: null, gitSha: null, sources: {} }, servableModels: [], strategies: ["A"], skipped: [],
      temperature: 0, baseUrl: "http://x", node: "v24", notes: [],
    } satisfies ReportMeta;
    const md = (toolset?: ReportMeta["toolset"]) => renderReport({ ...meta, ...(toolset ? { toolset } : {}) }, [rec()], [summarize("A", [rec()], new Set())], null);
    expect(md("edit")).toContain("- Agent tools: `--toolset edit` (write_file plus edit_file");
    expect(md("write-only")).toContain("- Agent tools: `--toolset write-only` (whole-file write_file only");
    expect(md()).not.toContain("Agent tools:");
  });
});
