import type { Logger } from "./logger.js";

export interface BatchWriterOptions<T> {
  /** Writes one batch (one multi-row INSERT). */
  write(rows: T[]): Promise<void>;
  logger: Logger;
  /** What is written, for logs. */
  name: string;
  /** Rows per statement. */
  maxBatch?: number;
  /** Longest time a row waits for its batch to fill. */
  flushIntervalMs?: number;
  /** Rows held in memory at most (waiting or being retried); beyond it new rows are dropped and counted. */
  maxBuffered?: number;
  /** Attempts per batch before its rows are dropped (and counted). */
  maxAttempts?: number;
}

/**
 * Micro-batching writer for append-only telemetry: rows are collected and written as one
 * multi-row INSERT every `maxBatch` rows or `flushIntervalMs`, whichever comes first, so a
 * request costs a fraction of a commit instead of one autocommit INSERT per table.
 *
 * Bounded: at most `maxBuffered` rows are held. A slow or broken database therefore costs
 * dropped telemetry (counted and logged), never unbounded memory. A failed batch is retried
 * on the next flush, up to `maxAttempts` attempts. Writes never throw to callers.
 */
export class BatchWriter<T> {
  private buffer: Array<{ row: T; attempts: number }> = [];
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> | null = null;
  private droppedCount = 0;
  private lastDropLog = 0;
  private readonly maxBatch: number;
  private readonly flushIntervalMs: number;
  private readonly maxBuffered: number;
  private readonly maxAttempts: number;

  constructor(private readonly opts: BatchWriterOptions<T>) {
    this.maxBatch = opts.maxBatch ?? 100;
    this.flushIntervalMs = opts.flushIntervalMs ?? 200;
    this.maxBuffered = opts.maxBuffered ?? 5_000;
    this.maxAttempts = opts.maxAttempts ?? 3;
  }

  /** Rows dropped since start (buffer full or out of attempts). */
  get dropped(): number {
    return this.droppedCount;
  }

  get buffered(): number {
    return this.buffer.length;
  }

  add(row: T): void {
    if (this.buffer.length >= this.maxBuffered) {
      this.drop(1, "buffer full");
      return;
    }
    this.buffer.push({ row, attempts: 0 });
    if (this.buffer.length >= this.maxBatch) this.kick();
    else this.arm();
  }

  /** Write everything buffered now (graceful shutdown, tests). Resolves when the buffer is empty or every row was dropped. */
  async flush(): Promise<void> {
    this.disarm();
    for (let guard = 0; guard < 1_000; guard++) {
      if (this.writing) await this.writing;
      else if (this.buffer.length === 0) return;
      else await this.writeNext();
    }
  }

  private arm(): void {
    if (this.timer || this.writing) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private kick(): void {
    this.disarm();
    if (this.writing || this.buffer.length === 0) return;
    void this.writeNext();
  }

  private writeNext(): Promise<void> {
    const batch = this.buffer.splice(0, this.maxBatch);
    const p = this.opts
      .write(batch.map((b) => b.row))
      .catch((err: unknown) => {
        const retry = batch.filter((b) => ++b.attempts < this.maxAttempts);
        const room = Math.max(0, this.maxBuffered - this.buffer.length);
        const kept = retry.slice(0, room);
        this.buffer.unshift(...kept);
        const lost = batch.length - kept.length;
        this.opts.logger.error({ err, rows: batch.length, retrying: kept.length, dropped: lost, sink: this.opts.name }, "failed to write telemetry batch");
        if (lost > 0) this.drop(lost, "write failed");
      })
      .finally(() => {
        this.writing = null;
        // More rows arrived meanwhile: a full batch goes now, a partial one on the timer.
        if (this.buffer.length >= this.maxBatch) this.kick();
        else if (this.buffer.length > 0) this.arm();
      });
    this.writing = p;
    return p;
  }

  private drop(n: number, reason: string): void {
    this.droppedCount += n;
    const now = Date.now();
    // At most one warning per 10 s: a dropping writer must not also flood the log.
    if (now - this.lastDropLog >= 10_000) {
      this.lastDropLog = now;
      this.opts.logger.warn({ sink: this.opts.name, reason, droppedTotal: this.droppedCount }, "telemetry rows dropped");
    }
  }
}
