import type { Sql } from "postgres";
import type { Logger } from "../observability/logger.js";

/**
 * Counts proxied requests (C11.2: forwarded, not analysed) into
 * `project_usage_daily.proxied_requests`, per project, environment and UTC day. Increments are
 * kept in memory and written every CLOUD_USAGE_FLUSH_MS in one statement; a failed write keeps
 * them for the next try. Never fails a request. (GW-5's usage counter takes this over.)
 */
export class ProxiedRequestCounter {
  readonly #pending = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  #flushing: Promise<void> | null = null;

  constructor(
    private readonly sql: Sql,
    private readonly logger: Logger,
    private readonly flushMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  add(projectId: string, environmentId: string): void {
    const day = this.now().toISOString().slice(0, 10);
    const key = `${projectId}|${environmentId}|${day}`;
    this.#pending.set(key, (this.#pending.get(key) ?? 0) + 1);
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.flush(), this.flushMs);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.flush();
  }

  /** Write what is pending. Concurrent calls share one write. */
  flush(): Promise<void> {
    this.#flushing ??= this.#write().finally(() => (this.#flushing = null));
    return this.#flushing;
  }

  get pending(): number {
    return this.#pending.size;
  }

  async #write(): Promise<void> {
    if (this.#pending.size === 0) return;
    const batch = [...this.#pending];
    this.#pending.clear();
    const projects: string[] = [];
    const environments: string[] = [];
    const days: string[] = [];
    const counts: number[] = [];
    for (const [key, n] of batch) {
      const [p, e, d] = key.split("|") as [string, string, string];
      projects.push(p);
      environments.push(e);
      days.push(d);
      counts.push(n);
    }
    try {
      // text[] first: the gateway's pool is shared with drizzle, which replaces postgres.js's date serializer, and a date[] parameter then fails.
      await this.sql`
        insert into project_usage_daily (project_id, environment_id, day, proxied_requests)
        select * from unnest(${projects}::uuid[], ${environments}::uuid[], ${days}::text[]::date[], ${counts}::bigint[])
        on conflict (project_id, environment_id, day)
        do update set proxied_requests = project_usage_daily.proxied_requests + excluded.proxied_requests`;
    } catch (err) {
      for (const [key, n] of batch) this.#pending.set(key, (this.#pending.get(key) ?? 0) + n);
      this.logger.warn({ err: err instanceof Error ? err.message : String(err), rows: batch.length }, "cloud: proxied request counts not written; will retry");
    }
  }
}
