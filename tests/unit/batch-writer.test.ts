import { describe, expect, it } from "vitest";
import { pino } from "pino";
import { BatchWriter } from "../../src/observability/batch-writer.js";
import { changedJson, sessionJson } from "../../src/core/sessions/session-store.postgres.js";
import type { SessionState } from "../../src/core/sessions/session.types.js";

const silent = pino({ level: "silent" });

describe("BatchWriter (D-35)", () => {
  it("writes one INSERT per batch, in arrival order", async () => {
    const batches: number[][] = [];
    const w = new BatchWriter<number>({ name: "t", logger: silent, maxBatch: 3, flushIntervalMs: 10_000, write: async (rows) => void batches.push(rows) });
    for (let i = 1; i <= 7; i++) w.add(i); // 1..3 leave at once as a full batch; 4..7 wait for flush
    await w.flush();
    expect(batches).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
  });

  it("writes a partial batch after the flush interval", async () => {
    const batches: number[][] = [];
    const w = new BatchWriter<number>({ name: "t", logger: silent, maxBatch: 100, flushIntervalMs: 20, write: async (rows) => void batches.push(rows) });
    w.add(1);
    w.add(2);
    expect(batches).toEqual([]);
    await new Promise((r) => setTimeout(r, 60));
    expect(batches).toEqual([[1, 2]]);
  });

  it("retries a failed batch, then drops it after maxAttempts (counted)", async () => {
    let fail = 1;
    const batches: number[][] = [];
    const w = new BatchWriter<number>({
      name: "t",
      logger: silent,
      maxBatch: 10,
      flushIntervalMs: 10_000,
      maxAttempts: 2,
      write: async (rows) => {
        if (fail-- > 0) throw new Error("db down");
        batches.push(rows);
      },
    });
    w.add(1);
    await w.flush();
    expect(batches).toEqual([[1]]);

    fail = 5;
    w.add(2);
    await w.flush();
    expect(w.dropped).toBe(1);
    expect(w.buffered).toBe(0);
  });

  it("loses only the row the database refuses, writing the batch's others", async () => {
    const written: number[] = [];
    const w = new BatchWriter<number>({
      name: "t",
      logger: silent,
      maxBatch: 10,
      flushIntervalMs: 10_000,
      write: async (rows) => {
        if (rows.includes(3)) throw Object.assign(new Error("invalid input syntax"), { code: "22P02" });
        written.push(...rows);
      },
    });
    for (let i = 1; i <= 5; i++) w.add(i);
    await w.flush();
    expect(written).toEqual([1, 2, 4, 5]);
    expect(w.dropped).toBe(1);
    expect(w.buffered).toBe(0);
  });

  it("waits, doubling the wait, between writes after a connection failure", async () => {
    const at: number[] = [];
    let fail = 2;
    const w = new BatchWriter<number>({
      name: "t",
      logger: silent,
      maxBatch: 1,
      flushIntervalMs: 1,
      retryBaseMs: 30,
      write: async () => {
        at.push(Date.now());
        if (fail-- > 0) throw new Error("connection refused");
      },
    });
    w.add(1); // a full batch: written at once, fails, retried after 30 ms, then after 60 ms
    await new Promise((r) => setTimeout(r, 200));
    expect(at).toHaveLength(3);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(25);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(55);
    expect(w.dropped).toBe(0);
  });

  it("bounds the buffer and counts what it drops", async () => {
    const w = new BatchWriter<number>({ name: "t", logger: silent, maxBatch: 100, flushIntervalMs: 10_000, maxBuffered: 2, write: async () => {} });
    for (let i = 0; i < 5; i++) w.add(i);
    expect(w.dropped).toBe(3);
    await w.flush();
  });
});

describe("session saves only rewrite changed JSONB (D-35)", () => {
  const state = (over: Partial<SessionState> = {}) =>
    ({
      initialRouting: { strategy: "balanced", affinity: "adaptive", constraints: [] },
      affinity: { anchorComplexity: null, lastSwitchAt: null },
      modelHistory: [{ model: "a", provider: "p", fromRequest: 1, toRequest: 1, requests: 1, errors: 0 }],
      recent: [],
      taskMetadata: null,
      ...over,
    }) as unknown as SessionState;

  it("marks everything changed without a previous snapshot", () => {
    expect(Object.values(changedJson(undefined, sessionJson(state())))).toEqual([true, true, true, true, true]);
  });

  it("marks only the columns that differ", () => {
    const prev = sessionJson(state());
    const next = sessionJson(state({ recent: [{ requestNumber: 2 }] as never }));
    expect(changedJson(prev, next)).toEqual({ initial_routing: false, affinity_state: false, model_history: false, recent: true, task_metadata: false });
  });
});
