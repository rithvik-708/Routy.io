import type { Sql } from "postgres";
import type { CloudPrincipal } from "../api/middleware/authentication.js";
import type { Logger } from "../observability/logger.js";
import { DropLogLimiter } from "../observability/tenant-ids.js";
import { cloudSpendCapReached, planLimitExceeded } from "../utils/errors.js";
import { secondsToUtcMidnight, utcDay } from "./day.js";
import { isAnalysed, limitState, type LimitEvent, type LimitState } from "./limits.js";

/** What a finished request adds to its environment's daily aggregates. */
export interface RequestUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  /** Estimated cost, discarded attempts included; null = unpriced (adds nothing). */
  costUsd: number | null;
  /** False for a request over the daily limit. */
  analysed: boolean;
}

/** A counted request: its number today for the project (1-based) and the limit state that gives. */
export interface CountedRequest {
  n: number;
  state: LimitState;
}

type Scope = Pick<CloudPrincipal, "projectId" | "environmentId">;
type CountScope = Scope & Pick<CloudPrincipal, "keyId" | "dailyRequestLimit">;

const COUNTERS = ["requests", "analysed", "unanalysed", "blocked", "proxied", "inputTokens", "outputTokens", "cachedInputTokens", "costUsd", "unanalysedCostUsd"] as const;
type Delta = Record<(typeof COUNTERS)[number], number>;

const zero = (): Delta => ({ requests: 0, analysed: 0, unanalysed: 0, blocked: 0, proxied: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, unanalysedCostUsd: 0 });
const addTo = (into: Delta, d: Delta): void => {
  for (const c of COUNTERS) into[c] += d[c];
};
const isZero = (d: Delta): boolean => COUNTERS.every((c) => d[c] === 0);

interface EnvironmentDay {
  /** Today's totals as last read from the database (what this instance has written included). */
  knownRequests: number;
  knownCostUsd: number;
  /** Counted here, not written yet. */
  pending: Delta;
  /** Being written by the running flush. */
  writing: Delta | null;
}

interface KeyUse {
  requests: number;
  lastUsedAt: number;
}

/** One project on one UTC day. */
interface ProjectDay {
  projectId: string;
  day: string;
  environments: Map<string, EnvironmentDay>;
  /** Uses per API key, not written yet. */
  keys: Map<string, KeyUse>;
  /** When each limit state was first entered here; `written` once it is in the database. */
  events: Map<LimitEvent, { at: number; written: boolean }>;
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
 * Daily usage, shared by every gateway instance through Postgres: per project and environment
 * (`project_usage_daily`), per API key (`api_key_usage_daily`), and the first time a project
 * entered each limit state (`project_limit_events`).
 *
 * Requests add to in-memory deltas; every flushMs (and on shutdown) the deltas are added to the
 * tables in one transaction, and today's totals are read back, so each instance sees the others'
 * traffic within one flush (a project may pass a threshold by up to that much). On first sight of a project in a day its totals are read before
 * the request goes on. Counting never fails a request: a failed write keeps the deltas for the
 * next flush, and a failed or slow first read starts from what this instance has seen.
 */
export class UsageCounter {
  readonly #days = new Map<string, ProjectDay>();
  readonly #now: () => number;
  readonly #fullLog = new DropLogLimiter();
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

  /**
   * Count an authenticated inference request, whatever its outcome will be, and decide its limit
   * state (C10). Call ready() first. A request that can't be counted is never limited.
   */
  countRequest(scope: CountScope): CountedRequest {
    const p = this.#project(scope.projectId);
    if (!p) return { n: 0, state: "ok" };
    const n = totalRequests(p) + 1;
    const state = limitState(n, scope.dailyRequestLimit);
    const { pending } = environmentOf(p, scope.environmentId);
    pending.requests += 1;
    if (isAnalysed(state)) pending.analysed += 1;
    else if (state === "exceeded") pending.unanalysed += 1;
    else pending.blocked += 1;
    this.#useKey(p, scope.keyId, 1);
    if (state !== "ok" && !p.events.has(state)) p.events.set(state, { at: this.#now(), written: false });
    return { n, state };
  }

  /** Count a proxied request (C11.2): outside the daily limit, but the key was used. */
  countProxied(scope: CountScope): void {
    const p = this.#project(scope.projectId);
    if (!p) return;
    environmentOf(p, scope.environmentId).pending.proxied += 1;
    this.#useKey(p, scope.keyId, 0);
  }

  /** 429 plan_limit_exceeded when the project is already blocked today (proxied requests, which are not counted). */
  assertNotBlocked(principal: CloudPrincipal, appUrl: string): void {
    const p = this.#project(principal.projectId);
    const n = p ? totalRequests(p) : 0;
    if (limitState(n, principal.dailyRequestLimit) === "blocked") throw this.blockedError(principal, n, appUrl);
  }

  blockedError(principal: CloudPrincipal, n: number, appUrl: string) {
    return planLimitExceeded(appUrl, n, principal.dailyRequestLimit!, secondsToUtcMidnight(this.#now()));
  }

  /** Add a finished request's tokens and cost. */
  addUsage(scope: Scope, u: RequestUsage): void {
    const e = this.#environment(scope);
    if (!e) return;
    e.pending.inputTokens += u.inputTokens ?? 0;
    e.pending.outputTokens += u.outputTokens ?? 0;
    e.pending.cachedInputTokens += u.cachedInputTokens ?? 0;
    if (u.costUsd === null || !Number.isFinite(u.costUsd) || u.costUsd <= 0) return;
    e.pending.costUsd += u.costUsd;
    if (!u.analysed) e.pending.unanalysedCostUsd += u.costUsd;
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
    return [...this.#days.values()].filter(hasPending).length;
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
        if (this.#fullLog.due()) this.opts.logger.warn({ projects: this.#days.size }, "cloud usage: too many projects waiting to be written; a request was not counted");
        return null;
      }
      p = { projectId, day: utcDay(this.#now()), environments: new Map(), keys: new Map(), events: new Map(), loading: null, loaded: false, lastServedAt: this.#now() };
      this.#days.set(key, p);
    }
    p.lastServedAt = this.#now();
    return p;
  }

  #environment(scope: Scope): EnvironmentDay | null {
    const p = this.#project(scope.projectId);
    return p ? environmentOf(p, scope.environmentId) : null;
  }

  #useKey(p: ProjectDay, keyId: string, requests: number): void {
    const k = p.keys.get(keyId);
    if (k) {
      k.requests += requests;
      k.lastUsedAt = this.#now();
    } else p.keys.set(keyId, { requests, lastUsedAt: this.#now() });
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
      const rows = await this.opts.sql<{ project_id: string; environment_id: string; requests: number; cost_usd: number }[]>`
        select project_id, environment_id, requests::float8 as requests, cost_usd::float8 as cost_usd
        from project_usage_daily where day = ${day}::date and project_id = any(${chunk.map((p) => p.projectId)}::uuid[])`;
      const byId = new Map(chunk.map((p) => [p.projectId, p]));
      for (const p of chunk) for (const e of p.environments.values()) e.knownRequests = e.knownCostUsd = 0;
      for (const r of rows) {
        const e = environmentOf(byId.get(r.project_id)!, r.environment_id);
        e.knownRequests = Number(r.requests);
        e.knownCostUsd = Number(r.cost_usd);
      }
    }
  }

  async #flush(): Promise<void> {
    const usage: UsageRow[] = [];
    const keys: KeyRow[] = [];
    const events: EventRow[] = [];
    for (const p of this.#days.values()) {
      for (const [environmentId, e] of p.environments) {
        if (isZero(e.pending)) continue;
        e.writing = e.pending;
        e.pending = zero();
        usage.push({ p, environmentId, e, d: e.writing });
      }
      for (const [keyId, use] of p.keys) keys.push({ p, keyId, use });
      p.keys = new Map();
      for (const [kind, event] of p.events) if (!event.written) events.push({ p, kind, event });
    }
    if (usage.length + keys.length + events.length > 0) {
      try {
        await this.#write(usage, keys, events);
        for (const u of usage) {
          u.e.knownRequests += u.d.requests;
          u.e.knownCostUsd += u.d.costUsd;
          u.e.writing = null;
        }
        for (const x of events) x.event.written = true;
      } catch (err) {
        for (const u of usage) {
          addTo(u.e.pending, u.d);
          u.e.writing = null;
        }
        for (const { p, keyId, use } of keys) {
          const k = p.keys.get(keyId);
          if (k) k.requests += use.requests; // used again meanwhile: the later time stays
          else p.keys.set(keyId, use);
        }
        this.#warn(err, "cloud usage: counts not written; kept for the next try");
        return;
      }
    }

    const now = this.#now();
    const today = utcDay(now);
    for (const [key, p] of this.#days) {
      if (!p.loading && !hasPending(p) && (p.day !== today || now - p.lastServedAt > ACTIVE_MS)) this.#days.delete(key);
    }
    const active = [...this.#days.values()].filter((p) => p.day === today);
    if (active.length === 0) return;
    try {
      await this.#readTotals(today, active);
    } catch (err) {
      this.#warn(err, "cloud usage: today's totals not re-read");
    }
  }

  /** One transaction, so a failed flush is retried as a whole and never counts a part twice. */
  async #write(usage: UsageRow[], keys: KeyRow[], events: EventRow[]): Promise<void> {
    // The same row order on every instance, so two flushes can't deadlock on each other's rows.
    usage.sort((a, b) => cmp(a.p.projectId, b.p.projectId) || cmp(a.environmentId, b.environmentId) || cmp(a.p.day, b.p.day));
    keys.sort((a, b) => cmp(a.keyId, b.keyId) || cmp(a.p.day, b.p.day));
    events.sort((a, b) => cmp(a.p.projectId, b.p.projectId) || cmp(a.p.day, b.p.day) || cmp(a.kind, b.kind));
    // Dates, timestamps and numerics go as text[]: the pool is shared with drizzle, which replaces
    // postgres.js's serializers for them, and a date[] or numeric[] parameter then fails.
    await this.opts.sql.begin(async (tx) => {
      for (const rows of chunks(usage)) {
        const col = <T>(f: (r: UsageRow) => T) => rows.map(f);
        await tx`
          insert into project_usage_daily as t
            (project_id, environment_id, day, requests, analysed_requests, unanalysed_requests, blocked_requests, proxied_requests,
             input_tokens, output_tokens, cached_input_tokens, cost_usd, unanalysed_cost_usd)
          select * from unnest(
            ${col((r) => r.p.projectId)}::uuid[], ${col((r) => r.environmentId)}::uuid[], ${col((r) => r.p.day)}::text[]::date[],
            ${col((r) => r.d.requests)}::bigint[], ${col((r) => r.d.analysed)}::bigint[], ${col((r) => r.d.unanalysed)}::bigint[],
            ${col((r) => r.d.blocked)}::bigint[], ${col((r) => r.d.proxied)}::bigint[],
            ${col((r) => r.d.inputTokens)}::bigint[], ${col((r) => r.d.outputTokens)}::bigint[], ${col((r) => r.d.cachedInputTokens)}::bigint[],
            ${col((r) => r.d.costUsd.toFixed(10))}::text[]::numeric[], ${col((r) => r.d.unanalysedCostUsd.toFixed(10))}::text[]::numeric[])
          on conflict (project_id, environment_id, day) do update set
            requests = t.requests + excluded.requests,
            analysed_requests = t.analysed_requests + excluded.analysed_requests,
            unanalysed_requests = t.unanalysed_requests + excluded.unanalysed_requests,
            blocked_requests = t.blocked_requests + excluded.blocked_requests,
            proxied_requests = t.proxied_requests + excluded.proxied_requests,
            input_tokens = t.input_tokens + excluded.input_tokens,
            output_tokens = t.output_tokens + excluded.output_tokens,
            cached_input_tokens = t.cached_input_tokens + excluded.cached_input_tokens,
            cost_usd = t.cost_usd + excluded.cost_usd,
            unanalysed_cost_usd = t.unanalysed_cost_usd + excluded.unanalysed_cost_usd`;
      }
      for (const rows of chunks(keys)) {
        await tx`
          insert into api_key_usage_daily as t (key_id, project_id, day, requests, last_used_at)
          select * from unnest(
            ${rows.map((r) => r.keyId)}::uuid[], ${rows.map((r) => r.p.projectId)}::uuid[], ${rows.map((r) => r.p.day)}::text[]::date[],
            ${rows.map((r) => r.use.requests)}::bigint[], ${rows.map((r) => new Date(r.use.lastUsedAt).toISOString())}::text[]::timestamptz[])
          on conflict (key_id, day) do update set
            requests = t.requests + excluded.requests,
            last_used_at = greatest(t.last_used_at, excluded.last_used_at)`;
      }
      for (const rows of chunks(events)) {
        await tx`
          insert into project_limit_events (project_id, day, kind, occurred_at)
          select * from unnest(
            ${rows.map((r) => r.p.projectId)}::uuid[], ${rows.map((r) => r.p.day)}::text[]::date[], ${rows.map((r) => r.kind)}::text[],
            ${rows.map((r) => new Date(r.event.at).toISOString())}::text[]::timestamptz[])
          on conflict do nothing`;
      }
    });
  }

  #warn(err: unknown, message: string): void {
    this.opts.logger.warn({ err: err instanceof Error ? err.message : String(err) }, message);
  }
}

interface UsageRow {
  p: ProjectDay;
  environmentId: string;
  e: EnvironmentDay;
  d: Delta;
}
interface KeyRow {
  p: ProjectDay;
  keyId: string;
  use: KeyUse;
}
interface EventRow {
  p: ProjectDay;
  kind: LimitEvent;
  event: { at: number; written: boolean };
}

function* chunks<T>(rows: readonly T[]): Generator<readonly T[]> {
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) yield rows.slice(i, i + ROWS_PER_STATEMENT);
}

/** The project's requests today, over its environments: read from the database plus counted here since. */
function totalRequests(p: ProjectDay): number {
  let n = 0;
  for (const e of p.environments.values()) n += e.knownRequests + (e.writing?.requests ?? 0) + e.pending.requests;
  return n;
}

const hasPending = (p: ProjectDay): boolean =>
  p.keys.size > 0 || [...p.environments.values()].some((e) => !isZero(e.pending)) || [...p.events.values()].some((e) => !e.written);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function environmentOf(p: ProjectDay, environmentId: string): EnvironmentDay {
  let e = p.environments.get(environmentId);
  if (!e) p.environments.set(environmentId, (e = { knownRequests: 0, knownCostUsd: 0, pending: zero(), writing: null }));
  return e;
}
