import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { JUDGE_RUBRIC_VERSION } from "../../src/audit/replay/scoring.js";
import { QualityChecker } from "../../src/core/routing/quality/quality-checker.js";
import { replaySeedCounts } from "../../src/core/routing/quality/replay-seed.js";
import { QualityStore } from "../../src/core/routing/quality/quality-store.js";
import { parseRoutingConfig } from "../../src/core/routing/routing.config.js";
import type { ModelConfig } from "../../src/core/models/model.types.js";

const cfg = parseRoutingConfig({ models: { a: { tier: "large" } }, quality: { live: { enabled: true, baselineModel: "base", judgeModel: "judge", minSamples: 2, maxQueue: 2, alertBelow: 0.5 } } });
const silent = pino({ level: "silent" });

describe("QualityStore live counts (#139)", () => {
  it("prefers the category's live rate once it has minSamples, else falls back as before", () => {
    const store = new QualityStore(null, cfg.quality, cfg.models);
    expect(store.estimate("a", "simple_qa")).toMatchObject({ source: "tier_heuristic", score: 0.75 });
    store.recordLive("a", "simple_qa", false);
    expect(store.estimate("a", "simple_qa")?.source).toBe("tier_heuristic");
    store.recordLive("a", "simple_qa", false);
    // (0 + 2 x 0.75) / (2 + 2)
    expect(store.estimate("a", "simple_qa")).toMatchObject({ source: "live_category", score: 0.375, sampleCount: 2 });
    expect(store.estimate("a", "coding")?.source).toBe("tier_heuristic");
    store.addLive("a", "*", 4, 4);
    expect(store.estimate("a", "coding")).toMatchObject({ source: "live_overall", sampleCount: 4 });
  });

  it("ignores live counts while live checks are off", () => {
    const off = parseRoutingConfig({ models: { a: { tier: "large" } } });
    const store = new QualityStore(null, off.quality, off.models);
    store.addLive("a", "simple_qa", 0, 50);
    expect(store.estimate("a", "simple_qa")?.source).toBe("tier_heuristic");
  });
});

describe("QualityChecker (#139)", () => {
  const job = (modelId: string) => ({ requestId: "r", decisionId: null, modelId, category: "simple_qa", request: { model: "auto", messages: [{ role: "user" as const, content: "hi" }], params: {}, stream: false }, answer: "x" });

  it("bounds the queue, skips the baseline's own answers, and survives a failing judge", async () => {
    const store = new QualityStore(null, cfg.quality, cfg.models);
    let calls = 0;
    const checker = new QualityChecker({
      config: cfg.quality.live,
      store,
      baseline: { answer: async () => "ref" },
      judge: { score: async () => (++calls === 1 ? Promise.reject(new Error("judge down")) : { score: 5, reason: "" }) },
      logger: silent,
    });
    checker.submit(job("base"));
    for (let i = 0; i < 4; i++) checker.submit(job("a"));
    await checker.flush();
    expect(checker.dropped).toBeGreaterThan(0);
    expect(store.liveFor("base", "simple_qa")).toBeUndefined();
    expect(store.liveFor("a", "simple_qa")!.total).toBeGreaterThanOrEqual(1);
  });

  it("warns once when a pass rate drops below alertBelow", async () => {
    const warnings: string[] = [];
    const logger = { ...silent, warn: (_o: unknown, msg: string) => void warnings.push(msg) } as never;
    const store = new QualityStore(null, cfg.quality, cfg.models);
    const checker = new QualityChecker({ config: cfg.quality.live, store, baseline: { answer: async () => "ref" }, judge: { score: async () => ({ score: 1, reason: "" }) }, logger });
    for (let i = 0; i < 4; i++) {
      checker.submit(job("a"));
      await checker.flush();
    }
    expect(warnings.filter((w) => w.startsWith("quality alert"))).toHaveLength(1);
  });
});

describe("replaySeedCounts (#139)", () => {
  it("maps provider:model rows to Routy models and counts passes", () => {
    const dir = mkdtempSync(join(tmpdir(), "routy-seed-"));
    const path = join(dir, "replay.json");
    writeFileSync(
      path,
      JSON.stringify({
        kind: "routy.audit.replay.v1",
        rubricVersion: JUDGE_RUBRIC_VERSION,
        rows: [
          { model: "deepinfra:llama", judgeScore: 5 },
          { model: "deepinfra:llama", judgeScore: 2 },
          { model: "deepinfra:llama", judgeScore: null },
          { model: "other:x", judgeScore: 5 },
        ],
      }),
    );
    const models = [{ id: "llama-70b", providerId: "deepinfra", providerModelId: "llama" }] as ModelConfig[];
    expect(replaySeedCounts(path, models, 4)).toEqual({ counts: [{ modelId: "llama-70b", category: "*", passed: 1, total: 2 }], skipped: 2 });
    writeFileSync(path, JSON.stringify({ kind: "routy.audit.replay.v1", rubricVersion: "old", rows: [] }));
    expect(() => replaySeedCounts(path, models, 4)).toThrow(/rubric/);
  });
});
