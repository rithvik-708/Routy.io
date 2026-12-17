import type { Logger } from "../../observability/logger.js";
import type { SessionConfig } from "../routing/routing.config.js";
import { COMPLEXITY_LEVELS, routingExecutes, type ComplexityLevel, type TaskCategory } from "../routing/routing.types.js";
import { cloneState, type SessionStore } from "./session-store.js";
import {
  MAX_MODEL_SEGMENTS,
  type FailedAttempt,
  type SessionAction,
  type SessionAffinityMode,
  type SessionRef,
  type SessionState,
  type SessionTurn,
} from "./session.types.js";

/** Cache entries a capacity eviction looks at, at most, before refusing the new session. */
const CAPACITY_EVICT_MAX_VISIT = 256;

export type SessionUnavailableReason = "disabled" | "store_error" | "store_timeout" | "breaker_open" | "capacity";

/** A request's hold on a session: the live state and the request's number within it. */
export interface SessionLease {
  readonly ref: SessionRef;
  readonly state: SessionState;
  readonly requestNumber: number;
  /** Set when this request revived an expired/terminated session id. */
  readonly revivedFrom: "expired" | "terminated" | null;
  /** Set once the request's turn has been recorded. */
  finished: boolean;
}

export type BeginResult = { ok: true; lease: SessionLease } | { ok: false; reason: SessionUnavailableReason; detail?: string };

export interface BeginOptions {
  strategy: string | null;
  affinity: SessionAffinityMode | null;
  constraintNames: string[];
  metadata?: Record<string, string> | undefined;
}

/** Outcome of session-aware routing that changes the session's preferred model. */
export interface AffinityCommit {
  action: SessionAction;
  model: string;
  provider: string | null;
  complexity: ComplexityLevel | null;
}

export interface TurnRecord {
  mode: SessionTurn["mode"];
  model: string | null;
  provider: string | null;
  ok: boolean;
  errorCode: string | null;
  disconnected: boolean;
  /** See SessionTurn.keyRateLimited. */
  keyRateLimited?: boolean;
  /** See SessionTurn.latencyMs: the served attempt's own turn time. */
  latencyMs: number;
  /** What the client waited, failed attempts included (session totalLatencyMs). Default: latencyMs. */
  elapsedMs?: number;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  toolCalls: number;
  fallbacks: number;
  phase: SessionTurn["phase"];
  action: SessionAction | null;
  /** See SessionTurn.truncated. */
  truncated?: boolean;
  /** See SessionTurn.midStreamFailure. */
  midStreamFailure?: boolean;
  /** See SessionTurn.cutOffDiscarded. */
  cutOffDiscarded?: string[];
  /** See SessionTurn.failedAttempts. */
  failedAttempts?: FailedAttempt[];
  /** See SessionTurn.category. */
  category?: TaskCategory | null;
}

/** What an agent turn's routing decision says about the session's task (R-52). */
export interface TaskNote {
  category: TaskCategory;
  complexity: { level: ComplexityLevel; score: number };
  /** This request was the first after a context compaction. */
  compactionDetected: boolean;
}

class TimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(`session lookup exceeded ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const MAX_METADATA_KEYS = 8;

/**
 * Owns live session state for this process.
 *
 * Read-through, write-behind: sessions are cached in an LRU map; a cache miss does
 * one indexed store read (shared by concurrent requests, bounded by
 * lookupTimeoutMs). Mutations happen synchronously in memory; snapshots are
 * persisted through a per-session serialized queue, so the latest state always
 * lands last and a slow store never blocks a request.
 *
 * Concurrency: routing decisions that depend on the session run under a
 * per-session mutex (withLock), so concurrent requests of one session observe each
 * other's affinity commits. Single-instance only: replicas need sticky routing by
 * session id (documented in docs/SESSION_ROUTING.md).
 *
 * Failure policy: when the store cannot be read (error, timeout, open breaker) or
 * capacity is exhausted, begin() returns { ok: false } and the caller routes the
 * request per request. Save failures are logged and never fail a request.
 */
export class SessionManager {
  private readonly cache = new Map<string, SessionState>();
  private readonly inflightLoads = new Map<string, Promise<SessionState | null>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly activeRequests = new Map<string, number>();
  private readonly writing = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly pendingWrites = new Set<Promise<void>>();
  private consecutiveStoreFailures = 0;
  private breakerOpenUntil = 0;
  private sweeper: NodeJS.Timeout | null = null;
  /** When ended sessions were last deleted (cleanup runs from the sweeper about once a day). */
  private lastCleanupAt = 0;

  constructor(
    private readonly opts: {
      store: SessionStore;
      config: SessionConfig;
      logger: Logger;
      now?: () => number;
    },
  ) {}

  get config(): SessionConfig {
    return this.opts.config;
  }

  get storeName(): string {
    return this.opts.store.name;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  get cachedSessions(): number {
    return this.cache.size;
  }

  start(): void {
    if (this.sweeper || this.opts.config.sweepIntervalMs === 0) return;
    this.sweeper = setInterval(() => void this.sweep(), this.opts.config.sweepIntervalMs);
    this.sweeper.unref();
  }

  async stop(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    await this.flush();
  }

  /** Wait for every queued snapshot write (graceful shutdown, tests). */
  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) await Promise.allSettled([...this.pendingWrites]);
  }

  // ---- Lookup and lifecycle ---------------------------------------------------------------

  private breakerOpen(): boolean {
    return this.now() < this.breakerOpenUntil;
  }

  private noteStoreFailure(): void {
    this.consecutiveStoreFailures++;
    if (this.consecutiveStoreFailures >= this.opts.config.breakerFailures) {
      this.breakerOpenUntil = this.now() + this.opts.config.breakerCooldownMs;
      this.consecutiveStoreFailures = 0;
      this.opts.logger.warn({ cooldownMs: this.opts.config.breakerCooldownMs }, "session store failing: skipping reads during cooldown");
    }
  }

  private loadShared(id: string): Promise<SessionState | null> {
    let p = this.inflightLoads.get(id);
    if (!p) {
      p = withTimeout(this.opts.store.load(id), this.opts.config.lookupTimeoutMs).finally(() => this.inflightLoads.delete(id));
      this.inflightLoads.set(id, p);
    }
    return p;
  }

  private touchCache(id: string, s: SessionState): void {
    this.cache.delete(id);
    this.cache.set(id, s);
    if (this.cache.size > this.opts.config.cacheMaxEntries) this.evictIdle(this.opts.config.cacheMaxEntries, id);
  }

  /**
   * Evict least recently used sessions down to `target` entries, skipping any with a
   * request in flight or a write pending (those must stay: their state is not persisted
   * yet, or a request is using it). An evicted session is reloaded from the store on its
   * next request.
   */
  private evictIdle(target: number, keep?: string, maxVisit = Infinity): void {
    let visited = 0;
    for (const [key] of this.cache) {
      if (this.cache.size <= target || visited++ >= maxVisit) break;
      if (key === keep || (this.activeRequests.get(key) ?? 0) > 0 || this.writing.has(key) || this.dirty.has(key)) continue;
      this.cache.delete(key);
    }
  }

  private isExpired(s: SessionState, now: number): boolean {
    return s.status !== "active" || now - s.lastActivityAt.getTime() > this.opts.config.idleTimeoutMs || now >= s.expiresAt.getTime();
  }

  private newState(ref: SessionRef, now: number): SessionState {
    const d = new Date(now);
    return {
      sessionId: ref.id,
      ...(ref.tenant ? { tenant: ref.tenant } : {}),
      source: ref.source,
      status: "active",
      generation: 1,
      createdAt: d,
      lastActivityAt: d,
      expiresAt: new Date(now + this.opts.config.maxLifetimeMs),
      endedAt: null,
      endReason: null,
      initialRouting: null,
      currentStrategy: null,
      affinityMode: null,
      currentModel: null,
      currentProvider: null,
      currentModelSince: null,
      currentPhase: null,
      affinity: { anchorComplexity: null, lastSwitchAt: null, taskCategory: null, peakComplexity: null, compactedAt: null },
      requestCount: 0,
      completedCount: 0,
      autoRequestCount: 0,
      modelSwitches: 0,
      forcedSwitches: 0,
      errorCount: 0,
      fallbackCount: 0,
      toolCallCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalReasoningTokens: 0,
      totalLatencyMs: 0,
      modelHistory: [],
      recent: [],
      taskMetadata: null,
      version: 0,
    };
  }

  /** Reset affinity state when an expired/terminated id is used again (aggregates continue). */
  private revive(s: SessionState, now: number): "expired" | "terminated" {
    const from: "expired" | "terminated" = s.status === "terminated" ? "terminated" : "expired";
    s.status = "active";
    s.generation += 1;
    s.endedAt = null;
    s.endReason = null;
    s.expiresAt = new Date(now + this.opts.config.maxLifetimeMs);
    s.currentModel = null;
    s.currentProvider = null;
    s.currentModelSince = null;
    s.currentPhase = null;
    s.affinity = { anchorComplexity: null, lastSwitchAt: null, taskCategory: null, peakComplexity: null, compactedAt: null };
    s.recent = [];
    return from;
  }

  /** Start a request within a session. Never throws: unavailability means request-level routing. */
  async begin(ref: SessionRef, opts: BeginOptions): Promise<BeginResult> {
    if (!this.opts.config.enabled) return { ok: false, reason: "disabled" };
    let state = this.cache.get(ref.id);
    if (!state) {
      if (this.breakerOpen()) return { ok: false, reason: "breaker_open" };
      try {
        const loaded = await this.loadShared(ref.id);
        this.consecutiveStoreFailures = 0;
        // Another request of the same session may have populated the cache meanwhile.
        state = this.cache.get(ref.id) ?? loaded ?? undefined;
      } catch (err) {
        this.noteStoreFailure();
        const timeout = err instanceof TimeoutError;
        this.opts.logger.warn({ err: timeout ? undefined : err, sessionId: ref.id }, timeout ? "session lookup timed out" : "session lookup failed");
        return { ok: false, reason: timeout ? "store_timeout" : "store_error" };
      }
      if (!state) {
        // Idle cached sessions are already persisted: evict them before refusing a new one. This
        // runs only right after a successful store lookup, so an evicted session can be reloaded.
        // At most CAPACITY_EVICT_MAX_VISIT entries are visited, so a cache full of busy sessions
        // does not cost a full scan per new session.
        if (this.cache.size >= this.opts.config.maxActiveSessions) {
          this.evictIdle(this.opts.config.maxActiveSessions - 1, undefined, CAPACITY_EVICT_MAX_VISIT);
        }
        if (this.cache.size >= this.opts.config.maxActiveSessions) return { ok: false, reason: "capacity" };
        state = this.newState(ref, this.now());
      }
    }

    const now = this.now();
    let revivedFrom: SessionLease["revivedFrom"] = null;
    if (state.version > 0 || state.requestCount > 0) {
      if (this.isExpired(state, now)) revivedFrom = this.revive(state, now);
    }
    this.touchCache(ref.id, state);
    state.requestCount += 1;
    state.lastActivityAt = new Date(now);
    if (state.requestCount === 1 || state.initialRouting === null) {
      state.initialRouting = { strategy: opts.strategy, affinity: opts.affinity, constraints: opts.constraintNames };
    }
    if (opts.strategy !== null) state.currentStrategy = opts.strategy;
    if (opts.affinity !== null) state.affinityMode = opts.affinity;
    if (opts.metadata) {
      const merged = { ...(state.taskMetadata ?? {}), ...opts.metadata };
      state.taskMetadata = Object.fromEntries(Object.entries(merged).slice(0, MAX_METADATA_KEYS));
    }
    this.activeRequests.set(ref.id, (this.activeRequests.get(ref.id) ?? 0) + 1);
    this.scheduleSave(state);
    return { ok: true, lease: { ref, state, requestNumber: state.requestCount, revivedFrom, finished: false } };
  }

  /** Read a session without starting a request (explain endpoint). Null when unknown. */
  async peek(id: string): Promise<SessionState | null> {
    const cached = this.cache.get(id);
    if (cached) return cloneState(cached);
    if (this.breakerOpen()) throw new Error("session store unavailable (breaker open)");
    return this.loadShared(id);
  }

  /**
   * Serialize the session-dependent part of routing per session, so concurrent
   * requests of one session observe each other's affinity commits.
   */
  async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => mine);
    this.locks.set(id, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(id) === chained) this.locks.delete(id);
    }
  }

  /** Apply an affinity decision (initial pick or switch) at decision time. */
  commit(lease: SessionLease, c: AffinityCommit): void {
    const s = lease.state;
    if (c.action === "initial" || (c.action === "switch" || c.action === "forced_switch")) {
      const changed = s.currentModel !== c.model;
      s.currentModel = c.model;
      s.currentProvider = c.provider;
      s.currentModelSince = lease.requestNumber;
      s.affinity.anchorComplexity = c.complexity;
      if (c.action !== "initial" && changed) {
        s.affinity.lastSwitchAt = lease.requestNumber;
        s.modelSwitches += 1;
        if (c.action === "forced_switch") s.forcedSwitches += 1;
      }
      this.scheduleSave(s);
    }
  }

  /**
   * Record what an agent turn's decision says about the session's task (R-52): its category
   * (kept from the first agent turn), its peak complexity, and a compaction when one was
   * detected. Only changes are saved.
   */
  noteTask(lease: SessionLease, n: TaskNote): void {
    const a = lease.state.affinity;
    let changed = false;
    if (!a.taskCategory) {
      a.taskCategory = n.category;
      changed = true;
    }
    const rank = (l: ComplexityLevel) => COMPLEXITY_LEVELS.indexOf(l);
    const peak = a.peakComplexity;
    if (!peak || rank(n.complexity.level) > rank(peak.level) || (n.complexity.level === peak.level && n.complexity.score > peak.score)) {
      a.peakComplexity = { level: n.complexity.level, score: n.complexity.score };
      changed = true;
    }
    if (n.compactionDetected && a.compactedAt == null) {
      a.compactedAt = lease.requestNumber;
      changed = true;
    }
    if (changed) this.scheduleSave(lease.state);
  }

  /**
   * Pre-response fallback served the request with a different model than the
   * preferred one: the executed model becomes preferred (forced switch).
   */
  adoptExecutedModel(lease: SessionLease, model: string, provider: string | null): void {
    const s = lease.state;
    if (s.currentModel === null || s.currentModel === model) return;
    s.currentModel = model;
    s.currentProvider = provider;
    s.currentModelSince = lease.requestNumber;
    s.affinity.lastSwitchAt = lease.requestNumber;
    s.modelSwitches += 1;
    s.forcedSwitches += 1;
    this.scheduleSave(s);
  }

  /** Record a finished request's structured outcome. Idempotent per lease. */
  recordTurn(lease: SessionLease, t: TurnRecord): void {
    if (lease.finished) return;
    lease.finished = true;
    const s = lease.state;
    const id = lease.ref.id;
    this.activeRequests.set(id, Math.max(0, (this.activeRequests.get(id) ?? 1) - 1));
    if ((this.activeRequests.get(id) ?? 0) === 0) this.activeRequests.delete(id);

    s.completedCount += 1;
    if (routingExecutes(t.mode)) s.autoRequestCount += 1;
    if (!t.ok && !t.disconnected) s.errorCount += 1;
    s.fallbackCount += t.fallbacks;
    s.toolCallCount += t.toolCalls;
    s.totalInputTokens += t.inputTokens ?? 0;
    s.totalOutputTokens += t.outputTokens ?? 0;
    s.totalReasoningTokens += t.reasoningTokens ?? 0;
    s.totalLatencyMs += t.elapsedMs ?? t.latencyMs;
    s.lastActivityAt = new Date(this.now());
    if (t.phase) s.currentPhase = t.phase;

    if (t.model) {
      const last = s.modelHistory[s.modelHistory.length - 1];
      if (last && last.model === t.model) {
        last.toRequest = lease.requestNumber;
        last.requests += 1;
        if (!t.ok && !t.disconnected) last.errors += 1;
      } else {
        s.modelHistory.push({
          model: t.model,
          provider: t.provider,
          fromRequest: lease.requestNumber,
          toRequest: lease.requestNumber,
          requests: 1,
          errors: !t.ok && !t.disconnected ? 1 : 0,
        });
        if (s.modelHistory.length > MAX_MODEL_SEGMENTS) s.modelHistory.splice(0, s.modelHistory.length - MAX_MODEL_SEGMENTS);
      }
    }

    s.recent.push({
      requestNumber: lease.requestNumber,
      mode: t.mode,
      model: t.model,
      ok: t.ok,
      errorCode: t.errorCode,
      disconnected: t.disconnected,
      ...(t.keyRateLimited ? { keyRateLimited: true } : {}),
      latencyMs: t.latencyMs,
      outputTokens: t.outputTokens,
      toolCalls: t.toolCalls,
      phase: t.phase,
      action: t.action,
      ...(t.truncated ? { truncated: true } : {}),
      ...(t.midStreamFailure ? { midStreamFailure: true } : {}),
      ...(t.cutOffDiscarded?.length ? { cutOffDiscarded: [...t.cutOffDiscarded] } : {}),
      ...(t.failedAttempts?.length ? { failedAttempts: t.failedAttempts.map((a) => ({ ...a })) } : {}),
      ...(t.inputTokens !== null ? { inputTokens: t.inputTokens } : {}),
      ...(t.category ? { category: t.category } : {}),
    });
    if (s.recent.length > this.opts.config.recentWindow) s.recent.splice(0, s.recent.length - this.opts.config.recentWindow);
    this.scheduleSave(s);
  }

  /** Release a lease whose request never reached inference (e.g. validation failure after begin). */
  release(lease: SessionLease): void {
    if (lease.finished) return;
    lease.finished = true;
    const id = lease.ref.id;
    this.activeRequests.set(id, Math.max(0, (this.activeRequests.get(id) ?? 1) - 1));
    if ((this.activeRequests.get(id) ?? 0) === 0) this.activeRequests.delete(id);
  }

  /** End a session explicitly. Returns false when the id is unknown. */
  async terminate(id: string, reason = "client_terminated"): Promise<SessionState | null> {
    let s = this.cache.get(id) ?? null;
    if (!s) s = await withTimeout(this.opts.store.load(id), Math.max(this.opts.config.lookupTimeoutMs, 2_000));
    if (!s) return null;
    if (s.status === "active") {
      s.status = "terminated";
      s.endedAt = new Date(this.now());
      s.endReason = reason;
      this.scheduleSave(s);
    }
    if ((this.activeRequests.get(id) ?? 0) === 0) this.cache.delete(id);
    return cloneState(s);
  }

  /** Expire idle sessions (cache first, then the store). */
  async sweep(): Promise<{ cached: number; stored: number }> {
    const now = this.now();
    let cached = 0;
    for (const [id, s] of [...this.cache]) {
      if ((this.activeRequests.get(id) ?? 0) > 0 || s.status !== "active") continue;
      if (this.isExpired(s, now)) {
        s.status = "expired";
        s.endedAt = new Date(now);
        s.endReason = now >= s.expiresAt.getTime() ? "max_lifetime" : "idle_timeout";
        this.scheduleSave(s);
        this.cache.delete(id);
        cached++;
      }
    }
    let stored = 0;
    try {
      await this.flush();
      stored = await this.opts.store.expireIdle(new Date(now - this.opts.config.idleTimeoutMs), new Date(now));
    } catch (err) {
      this.opts.logger.warn({ err }, "session sweep failed");
    }
    if (now - this.lastCleanupAt >= this.opts.config.cleanupIntervalMs) {
      this.lastCleanupAt = now;
      try {
        const deleted = await this.cleanup();
        if (deleted > 0) this.opts.logger.info({ deleted, retentionDays: this.opts.config.retentionDays }, "deleted ended sessions past retention");
      } catch (err) {
        this.opts.logger.warn({ err }, "session cleanup failed");
      }
    }
    return { cached, stored };
  }

  async cleanup(retentionDays = this.opts.config.retentionDays): Promise<number> {
    return this.opts.store.deleteEndedBefore(new Date(this.now() - retentionDays * 86_400_000));
  }

  // ---- Persistence -----------------------------------------------------------------------------

  private scheduleSave(s: SessionState): void {
    s.version += 1;
    const id = s.sessionId;
    if (this.writing.has(id)) {
      this.dirty.add(id);
      return;
    }
    this.writing.add(id);
    const loop = async () => {
      try {
        do {
          this.dirty.delete(id);
          try {
            await this.opts.store.save(cloneState(s));
          } catch (err) {
            this.noteStoreFailure();
            this.opts.logger.error({ err, sessionId: id, store: this.opts.store.name }, "failed to persist session");
          }
        } while (this.dirty.has(id));
      } finally {
        this.writing.delete(id);
      }
    };
    const p: Promise<void> = loop().finally(() => this.pendingWrites.delete(p));
    this.pendingWrites.add(p);
  }
}
