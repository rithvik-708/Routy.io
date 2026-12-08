import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateClassifier } from "../../../benchmarks/classifier-eval.js";
import { evaluateAgentWorkspace } from "../../../benchmarks/lib/evaluate.js";
import { burnHoldout, checkHoldoutRun, holdoutDigest, loadRegistry, registrySchema, sealHoldout, type HoldoutRegistry } from "../../../benchmarks/lib/holdouts.js";
import { renderReport, summarize, type ReportMeta, type RunRecord } from "../../../benchmarks/lib/report.js";
import { createWorkspace } from "../../../benchmarks/lib/sandbox.js";
import { loadManifest, loadTasks, type BenchTask } from "../../../benchmarks/lib/tasks.js";

// Issue #14 (E-14): fixes informed by the v1/v2 holdouts contaminate them. Burned holdouts are refused,
// fixes are validated on dev, and a fresh holdout (v4) is sealed until its one run.

const SHA = "a".repeat(64);
const registry = (datasets: HoldoutRegistry["datasets"]): HoldoutRegistry => ({ datasets });

describe("the committed holdout registry", () => {
  const reg = loadRegistry();

  // v4 is sealed until its one holdout run, which burns it (and is committed with the registry):
  // these tests hold before and after that run.
  it("parses, marks the v1 and v2 holdouts burned with what they informed, and v4 sealed or burned by its run", () => {
    expect(registrySchema.safeParse(reg).success).toBe(true);
    expect(reg.datasets["v1"]).toMatchObject({ status: "burned" });
    const v2 = reg.datasets["v2"]!;
    expect(v2.status).toBe("burned");
    if (v2.status === "burned") {
      expect(v2.runs).toEqual(["benchmarks/results/2026-12-07T09-05-45-311Z-holdout"]);
      for (const r of ["R-01", "R-02", "R-03", "R-04", "R-05", "R-06", "R-07"]) expect(v2.informed.some((i) => i.startsWith(r)), r).toBe(true);
      for (const run of v2.runs) expect(existsSync(run), run).toBe(true);
    }
    const v4 = reg.datasets["v4"]!;
    expect(["sealed", "burned"]).toContain(v4.status);
    if (v4.status === "burned") expect(v4.sha256, "burned through the registry: keeps its sealed hash").toBeDefined();
  });

  it("v4 is unchanged since it was sealed (editing a sealed holdout breaks this test)", () => {
    const v4 = reg.datasets["v4"]!;
    expect(holdoutDigest("v4")).toBe(v4.sha256);
  });

  it("the runner would refuse the burned v2 holdout, and accept v4 only while it is sealed", () => {
    expect(() => checkHoldoutRun("v2", { registry: reg, runDir: "benchmarks/results/new", allowBurned: false })).toThrow(/v2 holdout is burned/);
    if (reg.datasets["v4"]!.status === "sealed") {
      expect(checkHoldoutRun("v4", { registry: reg, runDir: "benchmarks/results/new", allowBurned: false })).toEqual({ status: "sealed", continuing: false });
    } else {
      expect(() => checkHoldoutRun("v4", { registry: reg, runDir: "benchmarks/results/new", allowBurned: false })).toThrow(/v4 holdout is burned/);
    }
  });
});

describe("checkHoldoutRun", () => {
  const sealed = registry({ v9: { status: "sealed", sealedOn: "2026-12-09", sha256: SHA } });
  const burned = registry({ v9: { status: "burned", since: "2026-12-09", runs: ["benchmarks/results/r1"], informed: [], reason: "seen" } });

  it("refuses a dataset without a registry entry", () => {
    expect(() => checkHoldoutRun("v9", { registry: registry({}), runDir: "x", allowBurned: true })).toThrow(/no entry in the holdout registry.*seal v9/);
  });

  it("accepts a sealed holdout only while its content matches the recorded hash", () => {
    expect(checkHoldoutRun("v9", { registry: sealed, runDir: "x", allowBurned: false, digest: () => SHA })).toEqual({ status: "sealed", continuing: false });
    expect(() => checkHoldoutRun("v9", { registry: sealed, runDir: "x", allowBurned: true, digest: () => "b".repeat(64) })).toThrow(/changed since it was sealed/);
  });

  it("refuses a burned holdout, unless explicitly allowed (with a warning) or continuing the run that burned it", () => {
    expect(() => checkHoldoutRun("v9", { registry: burned, runDir: "benchmarks/results/r2", allowBurned: false })).toThrow(/burned.*--allow-burned-holdout/);
    const allowed = checkHoldoutRun("v9", { registry: burned, runDir: "benchmarks/results/r2", allowBurned: true });
    expect(allowed).toMatchObject({ status: "burned", continuing: false });
    expect(allowed.warning).toMatch(/^BURNED HOLDOUT: .*NOT an unbiased estimate/);
    // Resuming the run that burned it: that run started on a sealed holdout.
    expect(checkHoldoutRun("v9", { registry: burned, runDir: "benchmarks/results/r1", allowBurned: false })).toEqual({ status: "sealed", continuing: true });
    // Resuming a later run on the burned holdout keeps its warning.
    const later = registry({ v9: { status: "burned", since: "2026-12-09", runs: ["benchmarks/results/r1", "benchmarks/results/r2"], informed: [], reason: "seen" } });
    const resumed = checkHoldoutRun("v9", { registry: later, runDir: "benchmarks/results/r2", allowBurned: false });
    expect(resumed).toMatchObject({ status: "burned", continuing: true });
    expect(resumed.warning).toMatch(/^BURNED HOLDOUT: .*NOT an unbiased estimate/);
  });
});

describe("burnHoldout and sealHoldout", () => {
  it("a run burns a sealed holdout, keeping its hash; later runs are appended once", () => {
    const sealed = registry({ v9: { status: "sealed", sealedOn: "2026-12-09", sha256: SHA } });
    const once = burnHoldout(sealed, "v9", { dir: "benchmarks/results/r1", date: "2026-12-10", gitSha: "abcdef1234567890" });
    expect(once.datasets["v9"]).toMatchObject({ status: "burned", since: "2026-12-10", runs: ["benchmarks/results/r1"], sha256: SHA });
    expect(burnHoldout(once, "v9", { dir: "benchmarks/results/r1", date: "x", gitSha: "y" })).toEqual(once);
    const twice = burnHoldout(once, "v9", { dir: "benchmarks/results/r2", date: "2026-12-11", gitSha: "z" });
    expect(twice.datasets["v9"]).toMatchObject({ since: "2026-12-10", runs: ["benchmarks/results/r1", "benchmarks/results/r2"] });
    expect(sealed.datasets["v9"]!.status).toBe("sealed"); // not mutated
  });

  it("a holdout is sealed once; a burned one can never be sealed again", () => {
    const reg = sealHoldout(registry({}), "v9", "2026-12-09", SHA);
    expect(reg.datasets["v9"]).toEqual({ status: "sealed", sealedOn: "2026-12-09", sha256: SHA });
    expect(() => sealHoldout(reg, "v9", "2026-12-10", SHA)).toThrow(/sealed once/);
    expect(() => sealHoldout(burnHoldout(reg, "v9", { dir: "d", date: "t", gitSha: "g" }), "v9", "x", SHA)).toThrow(/already in the holdout registry \(burned\)/);
  });

  it("the digest is deterministic, and unknown datasets have none (changes are caught via checkHoldoutRun above)", () => {
    const d1 = holdoutDigest("v4");
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(holdoutDigest("v4")).toBe(d1);
    expect(() => holdoutDigest("v3-does-not-exist")).toThrow();
  });
});

describe("report and classifier evaluation", () => {
  const meta = {
    datasetVersion: "v2", split: "holdout", runs: 1, startedAt: "a", finishedAt: "b", gitSha: "s", gitDirty: false, configHashes: {},
    qualityScores: { present: false, datasetVersion: null, gitSha: null, sources: {} }, servableModels: [], strategies: ["A"], skipped: [],
    temperature: 0, baseUrl: "http://x", node: "v24", notes: [],
  } satisfies ReportMeta;
  const rec: RunRecord = {
    strategy: "A", taskId: "t", split: "holdout", category: "code_generation", routedCategory: null, routedComplexity: null, run: 1, status: "passed", detail: "",
    modelPerTurn: [], decisionIds: [], requestIds: [], turns: 1, toolCalls: 0, retries: 0, ttftMs: 1, latencyMs: 1,
    inputTokens: 1, outputTokens: 1, reasoningTokens: null, costUsd: null, costKnown: false, finishReason: "stop", startedAt: "",
  };
  const md = (holdout?: ReportMeta["holdout"]) => renderReport({ ...meta, ...(holdout ? { holdout } : {}) }, [rec], [summarize("A", [rec], new Set())], null);

  it("the report header says when a holdout was burned, in bold, or that this run burns a sealed one", () => {
    expect(md({ version: "v2", status: "burned", warning: "BURNED HOLDOUT: x" })).toContain("- **BURNED HOLDOUT: x**");
    expect(md({ version: "v4", status: "sealed" })).toContain("- Holdout: the v4 holdout was sealed when this run started; this run burns it.");
    expect(md()).not.toContain("Holdout:");
  });

  it("the classifier evaluation refuses to read a sealed holdout", () => {
    if (loadRegistry().datasets["v4"]?.status === "sealed") {
      expect(() => evaluateClassifier(["v4"], "holdout", "config/routing.json")).toThrow(/v4 holdout is sealed/);
    }
    expect(evaluateClassifier(["v2"], "dev", "config/routing.json").length).toBeGreaterThan(0);
  });
});

// ---- dataset v4 --------------------------------------------------------------------------
const tasks = loadTasks("v4");
const filesUnder = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).replace(/\\/g, "/"));
    }
  };
  walk(dir);
  return out;
};
async function evalWith(task: BenchTask, overlays: string[]) {
  const ws = createWorkspace(join(task.dir, "workspace"));
  try {
    for (const o of overlays) cpSync(join(task.dir, o), ws.dir, { recursive: true });
    return await evaluateAgentWorkspace(task, ws.dir);
  } finally {
    ws.dispose();
  }
}

describe("benchmark dataset v4 (fresh holdout)", () => {
  it("has 12 holdout-only agent tasks mirroring the v2 holdout's task types, with v2 dev as its dev counterpart", () => {
    expect(loadManifest("v4")).toMatchObject({ version: "v4", devCounterpart: "v2" });
    expect(tasks).toHaveLength(12);
    expect(tasks.every((t) => t.split === "holdout" && t.kind === "agent")).toBe(true);
    const types = (ts: BenchTask[]) => ts.map((t) => t.taskType).sort();
    expect(types(tasks)).toEqual(types(loadTasks("v2").filter((t) => t.split === "holdout")));
  });

  it("keeps task ids disjoint from v1 and v2", () => {
    const older = new Set([...loadTasks("v1"), ...loadTasks("v2")].map((t) => t.id));
    for (const t of tasks) expect(older.has(t.id), t.id).toBe(false);
  });

  it("never ships hidden tests, mutants or references inside the agent workspace; no answers in prompts", () => {
    for (const t of tasks) {
      const ws = filesUnder(join(t.dir, "workspace"));
      for (const f of filesUnder(join(t.dir, "hidden"))) expect(ws, `${t.id}: ${f}`).not.toContain(f);
      expect(ws.some((f) => f.includes("hidden") || f.startsWith("mutants") || f.startsWith("reference")), t.id).toBe(false);
      const evs = t.evaluator.type === "all" ? t.evaluator.evaluators : [t.evaluator];
      for (const ev of evs) {
        if (ev.type === "agent_file_json") for (const v of Object.values(ev.expected)) expect(t.renderedPrompt.includes(JSON.stringify(v)), t.id).toBe(false);
        if (ev.type === "agent_tests") for (const h of ev.hiddenTests ?? []) expect(existsSync(join(t.dir, "hidden", h)), `${t.id}: ${h}`).toBe(true);
      }
    }
  });

  it("every mutant differs from the workspace source", () => {
    for (const t of tasks) {
      if (t.evaluator.type !== "agent_test_generation") continue;
      for (const m of t.evaluator.mutants) for (const f of filesUnder(join(t.dir, "mutants", m))) {
        expect(readFileSync(join(t.dir, "mutants", m, f), "utf8"), `${t.id}/${m}`).not.toBe(readFileSync(join(t.dir, "workspace", f), "utf8"));
      }
    }
  });

  it("is reproduced byte for byte by its generator", () => {
    const dir = mkdtempSync(join(tmpdir(), "routy-v4-gen-"));
    try {
      execFileSync(process.execPath, ["benchmarks/tasks/generate-v4.mjs", join(dir, "v4")], { stdio: "ignore" });
      const committed = join("benchmarks", "tasks", "v4");
      const files = filesUnder(committed).sort();
      expect(filesUnder(join(dir, "v4")).sort()).toEqual(files);
      for (const f of files) expect(readFileSync(join(dir, "v4", f), "utf8"), f).toBe(readFileSync(join(committed, f), "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v4 evaluator self-test: pristine fails, reference passes (2x)", { timeout: 300_000 }, () => {
  for (const task of tasks) {
    it(task.id, async () => {
      expect((await evalWith(task, [])).status).not.toBe("passed");
      const overlay = task.evaluator.type === "agent_test_generation" ? ["reference-tests"] : ["reference"];
      for (let i = 0; i < 2; i++) {
        const r = await evalWith(task, overlay);
        expect(r.status, `${r.detail}\n${r.testOutput ?? ""}`).toBe("passed");
      }
    });
  }
});
