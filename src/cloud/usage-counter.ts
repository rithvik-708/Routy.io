import type { Sql } from "postgres";
import type { CloudPrincipal } from "../api/middleware/authentication.js";
import type { Logger } from "../observability/logger.js";
import { cloudSpendCapReached } from "../utils/errors.js";
import { secondsToUtcMidnight, utcDay } from "./day.js";

/** What a finished request adds to its environment's daily aggregates. */
export interface RequestUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  /** Estimated cost, discarded attempts included; null = unpriced (adds nothing). */
  costUsd: number | null;
}

type Scope = Pick<CloudPrincipal, "projectId" | "environmentId">;

const COUNTERS = ["requests", "analysed", "inputTokens", "outputTokens", "cachedInputTokens", "costUsd"] as const;
type Delta = Record<(typeof COUNTERS)[number], number>;

const zero = (): Delta => ({ requests: 0, analysed: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 });
const addTo = (into: Delta, d: Delta): void => {
  for (const c of COUNTERS) into[c] += d[c];
};
const isZero = (d: Delta): boolean => COUNTERS.every((c) => d[c] === 0);

interface EnvironmentDay {
  /** Today's cost as last read from the database (what this instance has written included). */
  knownCostUsd: number;
  /** Counted here, not written yet. */
  pending: Delta;
  /** Being written by the running flush. */
  writing: Delta | null;
}

/** One project on one UTC day. */
interface ProjectDay {
  projectId: string;
  day: string;
  environments: Map<string, EnvironmentDay>;
  /** The first read of today's totals: requests wait for it (bounded). */
  loading: Promise<void> | null;
  loaded: boolean;
  lastServedAt: number;
}

export interface UsageCounterOptions {
  sql: Sql;
  logger: Logger;
  /** CLOUD_USAGE_FLUSH_MS */
  flushMs: number;
  now?: () => number;
  /** Longest wait for a project's totals on first sight; past it the request goes on with what is known. */
  loadTimeoutMs?: number;
  /** Projects held in memory at most (while the database is down, pending counts are kept up to this). */
  maxProjects?: number;
}

/** Totals are re-read on every flush for projects served this recently; idle ones are forgotten. */
const ACTIVE_MS = 10 * 60_000;
const ROWS_PER_STATEMENT = 1_000;

/**
 * Daily usage per project and environment (`project_usage_daily`), shared by every gateway
 * instance through Postgres.
 *
 * Requests add to in-memory deltas; every flushMs (and on shutdown) the deltas are added to the
 * table in one upsert, and today's totals are read back, so each instance sees the others'
 * traffic within one flush. On first sight of a project in a day its totals are read before
 * the request goes on. Counting never fails a request: a failed write keeps the deltas for the
 * next flush, and a failed or slow first read starts from what this instance has seen.
 */
export class UsageCounter {
  readonly #days = new Map<string, ProjectDay>();
  readonly #now: () => number;
  #timer: NodeJS.Timeout | null = null;
  #flushing: Promise<void> | null = null;

  constructor(private readonly opts: UsageCounterOptions) {
    this.#now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.flush(), this.opts.flushMs);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#flushing;
    await this.flush();
  }

  /** Read the project's totals for today if this instance hasn't yet. Never throws. */
  async ready(scope: Scope): Promise<void> {
    const p = this.#project(scope.projectId);
    if (!p || p.loaded) return;
    p.loading ??= this.#load(p).finally(() => {
      p.loading = null;
      p.loaded = true; // also after a failure: the next flush reads the totals again
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, this.opts.loadTimeoutMs ?? 2_000)));
    await Promise.race([p.loading, timeout]).finally(() => clearTimeout(timer));
  }

  /** Count an authenticated inference request. */
  countRequest(scope: Scope): void {
    const e = this.#environment(scope);
    if (!e) return;
    e.pending.requests += 1;
    e.pending.analysed += 1;
  }

  /** Add a finished request's tokens and cost. */
  addUsage(scope: Scope, u: RequestUsage): void {
    const e = this.#environment(scope);
    if (!e) return;
    e.pending.inputTokens += u.inputTokens ?? 0;
    e.pending.outputTokens += u.outputTokens ?? 0;
    e.pending.cachedInputTokens += u.cachedInputTokens ?? 0;
    if (u.costUsd !== null && Number.isFinite(u.costUsd) && u.costUsd > 0) e.pending.costUsd += u.costUsd;
  }

  /** The environment's estimated spend today: the shared total plus what this instance hasn't written. */
  spentToday(scope: Scope): number {
    const e = this.#days.get(this.#key(scope.projectId))?.environments.get(scope.environmentId);
    return e ? e.knownCostUsd + (e.writing?.costUsd ?? 0) + e.pending.costUsd : 0;
  }

  /**
   * 429 daily_spend_cap_reached once the environment's spend has reached its cap (C11.5).
   * Like the self-hosted cap: requests already in flight still finish, and only priced models count.
   */
  assertUnderSpendCap(principal: CloudPrincipal, appUrl: string): void {
    const cap = principal.dailySpendCapUsd;
    if (cap === null || this.spentToday(principal) < cap) return;
    throw cloudSpendCapReached(appUrl, principal.projectSlug, cap, secondsToUtcMidnight(this.#now()));
  }

  /** Write what is pending and re-read today's totals. Never throws; concurrent calls share one run. */
  flush(): Promise<void> {
    this.#flushing ??= this.#flush().finally(() => (this.#flushing = null));
    return this.#flushing;
  }

  /** Projects (per day) with counts not written yet. */
  get pendingProjects(): number {
    return [...this.#days.values()].filter((p) => [...p.environments.values()].some((e) => !isZero(e.pending))).length;
  }

  #key(projectId: string, day = utcDay(this.#now())): string {
    return `${projectId}|${day}`;
  }

  /** Today's entry, created on first sight; null when too many projects are held already. */
  #project(projectId: string): ProjectDay | null {
    const key = this.#key(projectId);
    let p = this.#days.get(key);
    if (!p) {
      if (this.#days.size >= (this.opts.maxProjects ?? 100_000)) {
        this.opts.logger.warn({ projects: this.#days.size }, "cloud usage: too many projects waiting to be written; a request was not counted");
        return null;
      }
      p = { projectId, day: utcDay(this.#now()), environments: new Map(), loading: null, loaded: false, lastServedAt: this.#now() };
      this.#days.set(key, p);
    }
    p.lastServedAt = this.#now();
    return p;
  }

  #environment(scope: Scope): EnvironmentDay | null {
    const p = this.#project(scope.projectId);
    return p ? environmentOf(p, scope.environmentId) : null;
  }

  async #load(p: ProjectDay): Promise<void> {
    try {
      await this.#readTotals(p.day, [p]);
    } catch (err) {
      this.#warn(err, "cloud usage: today's totals not read; counting from what this instance has seen");
    }
  }

  async #readTotals(day: string, projects: readonly ProjectDay[]): Promise<void> {
    for (let i = 0; i < projects.length; i += ROWS_PER_STATEMENT) {
      const chunk = projects.slice(i, i + ROWS_PER_STATEMENT);
      const rows = await this.opts.sql<{ project_id: string; environment_id: string; cost_usd: number }[]>`
        select project_id, environment_id, cost_usd::float8 as cost_usd
        from project_usage_daily where day = ${day}::date and project_id = any(${chunk.map((p) => p.projectId)}::uuid[])`;
      const byId = new Map(chunk.map((p) => [p.projectId, p]));
      for (const p of chunk) for (const e of p.environments.values()) e.knownCostUsd = 0;
      for (const r of rows) environmentOf(byId.get(r.project_id)!, r.environment_id).knownCostUsd = Number(r.cost_usd);
    }
  }

  async #flush(): Promise<void> {
    const entries = [...this.#days.values()];
    const written: Array<{ p: ProjectDay; environmentId: string; e: EnvironmentDay; d: Delta }> = [];
    for (const p of entries) {
      for (const [environmentId, e] of p.environments) {
        if (isZero(e.pending)) continue;
        e.writing = e.pending;
        e.pending = zero();
        written.push({ p, environmentId, e, d: e.writing });
      }
    }
    // The same order on every instance, so two flushes can't deadlock on each other's rows.
    written.sort((a, b) => cmp(a.p.projectId, b.p.projectId) || cmp(a.environmentId, b.environmentId) || cmp(a.p.day, b.p.day));
    try {
      for (let i = 0; i < written.length; i += ROWS_PER_STATEMENT) {
        const chunk = written.slice(i, i + ROWS_PER_STATEMENT);
        await this.#write(chunk);
        for (const w of chunk) {
          w.e.knownCostUsd += w.d.costUsd;
          w.e.writing = null;
        }
      }
    } catch (err) {
      for (const w of written) {
        if (!w.e.writing) continue; // its chunk was written
        addTo(w.e.pending, w.e.writing);
        w.e.writing = null;
      }
      this.#warn(err, "cloud usage: counts not written; kept for the next try");
      return;
    }

    const now = this.#now();
    const today = utcDay(now);
    const idle = (p: ProjectDay) => p.loading === null && (p.day !== today || now - p.lastServedAt > ACTIVE_MS) && [...p.environments.values()].every((e) => isZero(e.pending));
    for (const [key, p] of this.#days) if (idle(p)) this.#days.delete(key);
    const active = [...this.#days.values()].filter((p) => p.day === today);
    if (active.length === 0) return;
    try {
      await this.#readTotals(today, active);
    } catch (err) {
      this.#warn(err, "cloud usage: today's totals not re-read");
    }
  }

  async #write(rows: ReadonlyArray<{ p: ProjectDay; environmentId: string; d: Delta }>): Promise<void> {
    // Dates and numerics go as text[]: the pool is shared with drizzle, which replaces
    // postgres.js's serializers for them, and a date[] or numeric[] parameter then fails.
    const col = <T>(f: (r: (typeof rows)[number]) => T) => rows.map(f);
    await this.opts.sql`
      insert into project_usage_daily as t
        (project_id, environment_id, day, requests, analysed_requests, input_tokens, output_tokens, cached_input_tokens, cost_usd)
      select * from unnest(
        ${col((r) => r.p.projectId)}::uuid[], ${col((r) => r.environmentId)}::uuid[], ${col((r) => r.p.day)}::text[]::date[],
        ${col((r) => r.d.requests)}::bigint[], ${col((r) => r.d.analysed)}::bigint[],
        ${col((r) => r.d.inputTokens)}::bigint[], ${col((r) => r.d.outputTokens)}::bigint[], ${col((r) => r.d.cachedInputTokens)}::bigint[],
        ${col((r) => r.d.costUsd.toFixed(10))}::text[]::numeric[])
      on conflict (project_id, environment_id, day) do update set
        requests = t.requests + excluded.requests,
        analysed_requests = t.analysed_requests + excluded.analysed_requests,
        input_tokens = t.input_tokens + excluded.input_tokens,
        output_tokens = t.output_tokens + excluded.output_tokens,
        cached_input_tokens = t.cached_input_tokens + excluded.cached_input_tokens,
        cost_usd = t.cost_usd + excluded.cost_usd`;
  }

  #warn(err: unknown, message: string): void {
    this.opts.logger.warn({ err: err instanceof Error ? err.message : String(err) }, message);
  }
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function environmentOf(p: ProjectDay, environmentId: string): EnvironmentDay {
  let e = p.environments.get(environmentId);
  if (!e) p.environments.set(environmentId, (e = { knownCostUsd: 0, pending: zero(), writing: null }));
  return e;
}
