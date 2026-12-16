import type { DatabaseHandle } from "../database/client.js";
import type { Logger } from "./logger.js";

export interface RetentionOptions {
  /** Rows older than this are deleted; 0 keeps everything. */
  retentionDays: number;
  /** Time between prunes. */
  intervalMs?: number;
  /** Rows per DELETE statement (keeps locks and WAL bursts small). */
  batchSize?: number;
  /** DELETE statements per table per run at most (a large backlog is worked off over several runs). */
  maxBatchesPerRun?: number;
}

const TABLES = ["inference_requests", "routing_decisions", "quality_checks"] as const;

/**
 * Deletes telemetry rows older than TELEMETRY_RETENTION_DAYS from the append-only tables,
 * in small batches on a timer off the request path. Without it every tester's database
 * (and the cost of the routing stats refresh and of vacuum) grows without bound.
 */
export class TelemetryRetention {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly logger: Logger,
    private readonly opts: RetentionOptions,
  ) {}

  get enabled(): boolean {
    return this.opts.retentionDays > 0;
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    const interval = this.opts.intervalMs ?? 3_600_000;
    const schedule = (ms: number) => {
      this.timer = setTimeout(() => {
        void this.run().finally(() => {
          if (!this.stopped) schedule(interval);
        });
      }, ms);
      this.timer.unref();
    };
    // First run shortly after startup, not during it.
    schedule(Math.min(interval, 60_000));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => {});
  }

  /** One prune pass over every table. Never throws. */
  run(now = new Date()): Promise<Record<(typeof TABLES)[number], number>> {
    const p = this.prune(now)
      .catch((err: unknown) => {
        this.logger.warn({ err }, "telemetry retention prune failed; will retry on the next run");
        return { inference_requests: 0, routing_decisions: 0, quality_checks: 0 };
      })
      .finally(() => {
        if (this.running === p) this.running = null;
      });
    this.running = p;
    return p;
  }

  private async prune(now: Date): Promise<Record<(typeof TABLES)[number], number>> {
    const cutoff = new Date(now.getTime() - this.opts.retentionDays * 86_400_000).toISOString();
    const batch = this.opts.batchSize ?? 5_000;
    const maxBatches = this.opts.maxBatchesPerRun ?? 200;
    const sql = this.handle.sql;
    const deleted = { inference_requests: 0, routing_decisions: 0, quality_checks: 0 };
    for (const table of TABLES) {
      for (let i = 0; i < maxBatches && !this.stopped; i++) {
        const { count } = await sql`
          delete from ${sql(table)} where id in (
            select id from ${sql(table)} where created_at < ${cutoff}::timestamptz order by created_at limit ${batch})`;
        deleted[table] += count;
        if (count < batch) break;
      }
    }
    if (deleted.inference_requests + deleted.routing_decisions + deleted.quality_checks > 0) {
      this.logger.info({ ...deleted, retentionDays: this.opts.retentionDays }, "pruned old telemetry");
    }
    return deleted;
  }
}
