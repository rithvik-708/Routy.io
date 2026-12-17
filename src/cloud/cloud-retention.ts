import type { DatabaseHandle } from "../database/client.js";
import type { Logger } from "../observability/logger.js";
import { PLANS, RETENTION_DAYS, type Plan } from "./plans.js";

/** Daily aggregates (usage, key usage, limit events) are kept this long (contract C14). */
export const AGGREGATE_RETENTION_DAYS = 400;

const DAY_MS = 86_400_000;

/** Every telemetry table with a project_id; a purge empties them all for its project. */
const PROJECT_TABLES = [
  "inference_requests",
  "routing_decisions",
  "quality_checks",
  "routing_sessions",
  "project_usage_daily",
  "project_limit_events",
  "api_key_usage_daily",
] as const;
/** Per-request tables, deleted by plan. Ended sessions follow the same age, by ended_at. */
const REQUEST_TABLES = ["inference_requests", "routing_decisions", "quality_checks"] as const;
const AGGREGATE_TABLES = ["project_usage_daily", "project_limit_events", "api_key_usage_daily"] as const;

export interface CloudRetentionOptions {
  /** Time between runs. Half an hour, so a deleted project is gone within the hour even if a run is slow. */
  intervalMs?: number;
  /** Rows per DELETE statement (keeps locks and WAL bursts small). */
  batchSize?: number;
  /** DELETE statements per project and table per run at most; a large backlog is worked off over several runs. */
  maxBatches?: number;
}

export interface RetentionResult {
  /** Projects whose telemetry was deleted completely. */
  purged: string[];
  /** Rows deleted because they were older than their plan keeps them. */
  expired: number;
  /** Aggregate rows deleted because of their age. */
  aggregates: number;
}

/**
 * Deletes telemetry in cloud mode (contract C14): per-request rows and ended sessions older than
 * the project's plan keeps them, everything of deleted projects (and of projects the dashboard
 * asked to purge), and aggregates older than 400 days. Off the request path, in batches.
 *
 * Several instances may run it at once: rows another one is deleting are skipped. A deleted
 * project is found again on every run, so a row written late (a request that was still running)
 * is deleted by the next one.
 */
export class CloudRetention {
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = false;

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly logger: Logger,
    private readonly opts: CloudRetentionOptions = {},
  ) {}

  start(): void {
    if (this.#timer || this.#stopped) return;
    const interval = this.opts.intervalMs ?? 1_800_000;
    const schedule = (ms: number) => {
      this.#timer = setTimeout(() => {
        void this.run().finally(() => {
          if (!this.#stopped) schedule(interval);
        });
      }, ms);
      this.#timer.unref();
    };
    // First run shortly after startup, not during it.
    schedule(Math.min(interval, 60_000));
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running?.catch(() => {});
  }

  /** One pass. Never throws; a step that fails is logged and tried again on the next run. */
  async run(now = new Date()): Promise<RetentionResult> {
    const result: RetentionResult = { purged: [], expired: 0, aggregates: 0 };
    const p = (async () => {
      await this.#step("purge", async () => void (result.purged = await this.#purgeProjects()));
      await this.#step("plan retention", async () => void (result.expired = await this.#expireByPlan(now)));
      await this.#step("aggregates", async () => void (result.aggregates = await this.#expireAggregates(now)));
      if (result.purged.length + result.expired + result.aggregates > 0) {
        this.logger.info({ purged_projects: result.purged, expired_rows: result.expired, aggregate_rows: result.aggregates }, "cloud retention: deleted telemetry");
      }
    })();
    this.#running = p;
    await p.finally(() => {
      if (this.#running === p) this.#running = null;
    });
    return result;
  }

  async #step(name: string, work: () => Promise<void>): Promise<void> {
    if (this.#stopped) return;
    try {
      await work();
    } catch (err) {
      this.#warn(err, { step: name });
    }
  }

  #warn(err: unknown, detail: Record<string, unknown>): void {
    this.logger.warn({ ...detail, err: err instanceof Error ? err.message : String(err) }, "cloud retention: failed; will retry on the next run");
  }

  async #purgeProjects(): Promise<string[]> {
    const sql = this.handle.sql;
    const requested = await sql<{ project_id: string; asked: string }[]>`select project_id, requested_at::text as asked from project_purges where done_at is null`;
    const asked = new Map(requested.map((r) => [r.project_id, r.asked]));
    const purged: string[] = [];
    for (const projectId of new Set([...asked.keys(), ...(await this.#goneProjects())])) {
      if (this.#stopped) break;
      try {
        let complete = true;
        for (const table of PROJECT_TABLES) {
          const { finished } = await this.#deleteBatches(() => {
            // ctid: the aggregate tables have no id column.
            return sql`delete from ${sql(table)} where ctid = any(array(
              select ctid from ${sql(table)} where project_id = ${projectId} limit ${this.#batch} for update skip locked))`;
          });
          complete &&= finished;
        }
        if (!complete) continue; // more than one run's worth: the next one goes on
        // Only the request this run saw: a newer one stays open.
        if (asked.has(projectId)) await sql`update project_purges set done_at = now() where project_id = ${projectId} and requested_at = ${asked.get(projectId)!}::timestamptz`;
        purged.push(projectId);
      } catch (err) {
        this.#warn(err, { step: "purge", project_id: projectId });
      }
    }
    return purged;
  }

  /**
   * Projects with telemetry that are deleted in, or missing from, the control schema.
   *
   * "Missing" is only believed while the control schema has projects at all: an empty answer
   * means it can't be read properly (a lost grant or row level security policy, the wrong
   * database), and must never delete every tenant's data.
   */
  async #goneProjects(): Promise<string[]> {
    const sql = this.handle.sql;
    const [control] = await sql<{ readable: boolean }[]>`select exists (select 1 from control.projects) as readable`;
    // The two large tables are walked one project at a time over their (project_id, …) index.
    const distinct = (table: "inference_requests" | "routing_decisions") => sql`
      (with recursive ids as (
         (select project_id from ${sql(table)} where project_id is not null order by project_id limit 1)
         union all
         select (select t.project_id from ${sql(table)} t where t.project_id > ids.project_id order by t.project_id limit 1) from ids where ids.project_id is not null
       ) select project_id from ids where project_id is not null)`;
    const rows = await sql<{ project_id: string }[]>`
      select k.project_id from (
        ${distinct("inference_requests")} union ${distinct("routing_decisions")}
        union select project_id from routing_sessions where project_id is not null
        union select project_id from quality_checks where project_id is not null
        union select project_id from project_usage_daily
        union select project_id from project_limit_events
        union select project_id from api_key_usage_daily
      ) k
      left join control.projects p on p.id = k.project_id
      where p.id is null or p.deleted_at is not null`;
    if (rows.length > 0 && !control?.readable) {
      this.logger.error({ projects: rows.length }, "cloud retention: control.projects is empty or unreadable; not deleting telemetry of projects that look missing");
      return [];
    }
    return rows.map((r) => r.project_id);
  }

  async #expireByPlan(now: Date): Promise<number> {
    const sql = this.handle.sql;
    const projects = await sql<{ id: string; plan: Plan }[]>`
      select p.id, ep.effective_plan as plan
      from control.projects p join control.org_effective_plan ep on ep.org_id = p.org_id
      where p.deleted_at is null order by p.id`;
    const cutoff = (plan: Plan) => new Date(now.getTime() - RETENTION_DAYS[plan] * DAY_MS).toISOString();
    let deleted = 0;
    for (const { id, plan } of projects) {
      if (this.#stopped) return deleted;
      try {
        for (const table of REQUEST_TABLES) {
          const r = await this.#deleteBatches(
            () => sql`delete from ${sql(table)} where id in (
              select id from ${sql(table)} where project_id = ${id} and created_at < ${cutoff(plan)}::timestamptz limit ${this.#batch} for update skip locked)`,
          );
          deleted += r.rows;
        }
      } catch (err) {
        this.#warn(err, { step: "plan retention", project_id: id });
      }
    }
    // Sessions have no project index (a save must stay a HOT update): per plan, over the ended_at index.
    for (const plan of PLANS) {
      const ids = projects.filter((p) => p.plan === plan).map((p) => p.id);
      if (ids.length === 0 || this.#stopped) continue;
      const r = await this.#deleteBatches(
        () => sql`delete from routing_sessions where id in (
          select id from routing_sessions
          where status <> 'active' and ended_at < ${cutoff(plan)}::timestamptz and project_id = any(${ids}::uuid[]) limit ${this.#batch} for update skip locked)`,
      );
      deleted += r.rows;
    }
    return deleted;
  }

  async #expireAggregates(now: Date): Promise<number> {
    const sql = this.handle.sql;
    const oldest = new Date(now.getTime() - AGGREGATE_RETENTION_DAYS * DAY_MS).toISOString().slice(0, 10);
    let deleted = 0;
    for (const table of AGGREGATE_TABLES) {
      const r = await this.#deleteBatches(
        () => sql`delete from ${sql(table)} where ctid = any(array(select ctid from ${sql(table)} where day < ${oldest}::date limit ${this.#batch} for update skip locked))`,
      );
      deleted += r.rows;
    }
    return deleted;
  }

  get #batch(): number {
    return this.opts.batchSize ?? 5_000;
  }

  /** Repeat a limited DELETE until it finds less than a batch, up to maxBatches. */
  async #deleteBatches(statement: () => PromiseLike<{ count: number }>): Promise<{ rows: number; finished: boolean }> {
    let rows = 0;
    for (let i = 0; i < (this.opts.maxBatches ?? 200) && !this.#stopped; i++) {
      const { count } = await statement();
      rows += count;
      if (count < this.#batch) return { rows, finished: true };
    }
    return { rows, finished: false };
  }
}
