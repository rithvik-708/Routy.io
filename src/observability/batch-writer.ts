import type { Logger } from "./logger.js";
import { DropLogLimiter } from "./tenant-ids.js";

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
  /** Attempts per row before it is dropped (and counted). */
  maxAttempts?: number;
  /** Wait after the first failed write; it doubles per consecutive failure, up to retryMaxMs. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Routy Cloud: the project a row belongs to, named in the warning when it is dropped. */
  projectOf?: (row: T) => string | undefined;
}

/**
 * The database refused the rows themselves (SQLSTATE class 22 data exception, 23 integrity
 * constraint violation), not the connection: retrying the same statement cannot succeed,
 * but the batch's other rows can be written without the bad one.
 */
export function isRowError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^(22|23)[0-9A-Z]{3}$/.test(code);
}

/**
 * Micro-batching writer for append-only telemetry: rows are collected and written as one
 * multi-row INSERT every `maxBatch` rows or `flushIntervalMs`, whichever comes first, so a
 * request costs a fraction of a commit instead of one autocommit INSERT per table.
 *
 * Bounded: at most `maxBuffered` rows are held. A slow or broken database therefore costs
 * dropped telemetry (counted and logged), never unbounded memory. Writes never throw to callers.
 *
 * Failures: when the database refuses a row (isRowError), the batch's rows are written one
 * per statement, so only the bad row is lost. Any other failure (connection, timeout) puts
 * the batch back and waits before the next write, doubling the wait per consecutive failure
 * (retryBaseMs up to retryMaxMs), so a short outage is ridden out instead of burning every
 * attempt in a few milliseconds. A row is dropped after `maxAttempts` failed writes. Error
 * logs are rate-limited like drop warnings.
 */
export class BatchWriter<T> {
  private buffer: Array<{ row: T; attempts: number; solo: boolean }> = [];
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> | null = null;
  private droppedCount = 0;
  private readonly dropLog = new DropLogLimiter();
  private lastErrorLog = 0;
  private suppressedErrors = 0;
  private consecutiveFailures = 0;
  private retryAt = 0;
  private readonly maxBatch: number;
  private readonly flushIntervalMs: number;
  private readonly maxBuffered: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  constructor(private readonly opts: BatchWriterOptions<T>) {
    this.maxBatch = opts.maxBatch ?? 100;
    this.flushIntervalMs = opts.flushIntervalMs ?? 200;
    this.maxBuffered = opts.maxBuffered ?? 5_000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.retryBaseMs = opts.retryBaseMs ?? 500;
    this.retryMaxMs = opts.retryMaxMs ?? 10_000;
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
      this.drop([row], "buffer full");
      return;
    }
    this.buffer.push({ row, attempts: 0, solo: false });
    if (this.buffer.length >= this.maxBatch) this.kick();
    else this.arm();
  }

  /**
   * Write everything buffered now (graceful shutdown, tests), without the retry wait (the
   * caller bounds the flush). Resolves when the buffer is empty or every row was dropped.
   */
  async flush(): Promise<void> {
    this.disarm();
    for (let guard = 0; guard < 100_000; guard++) {
      if (this.writing) await this.writing;
      else if (this.buffer.length === 0) return;
      else await this.writeNext();
    }
  }

  private arm(): void {
    if (this.timer || this.writing) return;
    const wait = Math.max(this.flushIntervalMs, this.retryAt - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, wait);
    this.timer.unref();
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private kick(): void {
    if (this.writing || this.buffer.length === 0) return;
    // Backing off after a failure: the timer runs the next write.
    if (Date.now() < this.retryAt) return this.arm();
    this.disarm();
    void this.writeNext();
  }

  private writeNext(): Promise<void> {
    // Rows of a batch the database refused go one per statement, to find the bad one.
    const batch = this.buffer[0]?.solo ? this.buffer.splice(0, 1) : this.buffer.splice(0, this.maxBatch);
    const p = this.opts
      .write(batch.map((b) => b.row))
      .then(() => {
        this.consecutiveFailures = 0;
        this.retryAt = 0;
      })
      .catch((err: unknown) => {
        const rowError = isRowError(err);
        let retry: typeof batch;
        if (rowError && batch.length > 1) {
          // Not the batch's fault as a whole: each row gets its own statement, no attempt used.
          retry = batch.map((b) => ({ ...b, solo: true }));
        } else {
          retry = batch.filter((b) => ++b.attempts < this.maxAttempts);
        }
        if (!rowError) {
          this.consecutiveFailures += 1;
          this.retryAt = Date.now() + Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (this.consecutiveFailures - 1));
        }
        const room = Math.max(0, this.maxBuffered - this.buffer.length);
        const kept = retry.slice(0, room);
        this.buffer.unshift(...kept);
        const keptRows = new Set(kept.map((b) => b.row));
        const lostRows = batch.filter((b) => !keptRows.has(b.row)).map((b) => b.row);
        const lost = lostRows.length;
        this.logError(err, { rows: batch.length, retrying: kept.length, dropped: lost, rowError });
        if (lost > 0) this.drop(lostRows, rowError ? "row refused by the database" : "write failed");
      })
      .finally(() => {
        this.writing = null;
        // More rows arrived meanwhile: a full batch (or a row being isolated) goes now, a partial one on the timer.
        if (this.buffer.length >= this.maxBatch || this.buffer[0]?.solo) this.kick();
        else if (this.buffer.length > 0) this.arm();
      });
    this.writing = p;
    return p;
  }

  /** At most one error line per 10 s; the next one says how many were suppressed. */
  private logError(err: unknown, detail: Record<string, unknown>): void {
    const now = Date.now();
    if (now - this.lastErrorLog < 10_000) {
      this.suppressedErrors += 1;
      return;
    }
    this.lastErrorLog = now;
    const suppressed = this.suppressedErrors;
    this.suppressedErrors = 0;
    this.opts.logger.error({ err, ...detail, sink: this.opts.name, ...(suppressed > 0 ? { suppressed } : {}) }, "failed to write telemetry batch");
  }

  private drop(rows: readonly T[], reason: string): void {
    this.droppedCount += rows.length;
    // At most one warning per 10 s (per project): a dropping writer must not also flood the log.
    for (const project of new Set(rows.map((r) => this.opts.projectOf?.(r)))) {
      if (!this.dropLog.due(project)) continue;
      this.opts.logger.warn({ ...(project ? { project_id: project } : {}), sink: this.opts.name, reason, droppedTotal: this.droppedCount }, "telemetry rows dropped");
    }
  }
}
