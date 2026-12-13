import { describe, expect, it } from "vitest";
import { firstDataHoldMsFor, loadModelsFile } from "../../src/config/models.js";

/**
 * p99 of the longest turn per single-model session in the v2 holdout
 * (benchmarks/results/2026-12-07T09-05-45-311Z-holdout/runs.jsonl). A first-byte limit
 * within 10% of it cuts off ordinary slow turns (H-31).
 *
 * nim-minimax-m3.1-flash is left out on purpose: its long turns (p99 525 s) are long
 * reasoning streams whose data keeps flowing, which the first-byte and idle-gap limits
 * do not cut; its first byte arrives well within its 120 s limit.
 */
const HOLDOUT_P99_TURN_MS: Record<string, number> = {
  "nim-laguna-xs": 82_750,
  "nim-nemotron-lightning": 129_327,
  "nim-nemotron-ultra": 88_795,
};

describe("shipped per-model timeouts (H-31)", () => {
  const models = Object.fromEntries(loadModelsFile("config/models.json").map((m) => [m.id, m]));

  it.each(Object.entries(HOLDOUT_P99_TURN_MS))("%s: the first-byte limit is more than 10%% above its holdout p99 turn", (id, p99) => {
    const firstByte = models[id]?.timeouts?.firstByteMs ?? 60_000;
    expect(p99).toBeLessThan(firstByte * 0.9);
  });

  it("holds a streaming response back longer than every shipped first-byte limit", () => {
    const all = Object.values(models);
    for (const requestTimeoutMs of [1_000, 60_000, 900_000]) {
      const hold = firstDataHoldMsFor(all, requestTimeoutMs);
      for (const m of all) expect(hold).toBeGreaterThan(m.timeouts?.firstByteMs ?? requestTimeoutMs);
    }
  });

  it("gives nemotron-lightning an idle limit above its holdout p99 turn", () => {
    expect(HOLDOUT_P99_TURN_MS["nim-nemotron-lightning"]).toBeLessThan(models["nim-nemotron-lightning"]!.timeouts!.idleMs!);
  });

  it("sets an explicit idle limit on every enabled NIM model, independent of REQUEST_TIMEOUT_MS (R-40)", () => {
    const nim = Object.values(models).filter((m) => m.enabled && m.providerId === "nvidia-nim");
    expect(nim.length).toBeGreaterThan(0);
    for (const m of nim) expect(m.timeouts?.idleMs, m.id).toBeTypeOf("number");
  });

  it("gives laguna the same 120 s for idle gaps as for the first byte", () => {
    expect(models["nim-laguna-xs"]?.timeouts).toMatchObject({ firstByteMs: 120_000, idleMs: 120_000 });
  });
});
