import type { Sql } from "postgres";
import type { Authenticator, CloudPrincipal } from "../api/middleware/authentication.js";
import type { Logger } from "../observability/logger.js";
import { invalidCloudApiKey, keyVerificationUnavailable, type RoutyError } from "../utils/errors.js";
import { API_KEY_PATTERN, apiKeyShortForm, displayPrefix, ENVIRONMENT_SHORT_FORMS, sha256Hex, type EnvironmentName } from "./keys.js";
import { TtlLruCache } from "./lru-cache.js";
import { effectiveDailyRequestLimit, PLANS, type Plan } from "./plans.js";

/** One row of the contract's key lookup (C4.3), as the gateway reads it. */
export interface KeyRow {
  key_id: string;
  project_id: string;
  environment_id: string;
  environment: string;
  mode: string;
  strategy: string;
  daily_spend_cap_usd: string | null;
  org_id: string;
  project_slug: string;
  daily_request_limit: number | null;
  effective_plan: string;
}

/** Where key rows come from: the control schema in production, a stub in tests. */
export interface KeyLookup {
  /** The row for this key hash, null when no live key has it. Throws when the store can't be read. */
  findByHash(keyHash: string): Promise<KeyRow | null>;
}

/** Contract C4.3, exactly: the joins and filters must not change (columns may be added). */
export class PostgresKeyLookup implements KeyLookup {
  constructor(private readonly sql: Sql) {}

  async findByHash(keyHash: string): Promise<KeyRow | null> {
    const rows = await this.sql<KeyRow[]>`
      select k.id            as key_id,
             k.project_id,
             k.environment_id,
             e.name          as environment,
             e.mode,
             e.strategy,
             e.daily_spend_cap_usd,
             e.updated_at    as environment_updated_at,
             p.org_id,
             p.slug          as project_slug,
             p.daily_request_limit,
             ep.effective_plan
      from control.api_keys k
      join control.environments e      on e.id = k.environment_id
      join control.projects p          on p.id = k.project_id
      join control.org_effective_plan ep on ep.org_id = p.org_id
      where k.key_hash = ${keyHash}
        and k.revoked_at is null
        and p.deleted_at is null`;
    return rows[0] ?? null;
  }
}

export interface CloudKeyAuthenticatorOptions {
  lookup: KeyLookup;
  logger: Logger;
  /** ROUTY_DASHBOARD_URL, for the 401 message. */
  appUrl: string;
  /** CLOUD_AUTH_CACHE_MAX */
  cacheMax: number;
  /** CLOUD_AUTH_CACHE_TTL_MS: how long a valid key is trusted without asking the database. */
  positiveTtlMs: number;
  /** CLOUD_AUTH_NEGATIVE_TTL_MS: how long an unknown key is refused without asking again. */
  negativeTtlMs: number;
  now?: () => number;
}

const MODES = ["shadow", "auto", "passthrough"] as const;
const STRATEGIES = ["balanced", "cheapest", "quality_first"] as const;
const isOneOf = <T extends string>(values: readonly T[], v: string): v is T => (values as readonly string[]).includes(v);

/**
 * Authenticates Routy Cloud tenant keys (contract C5, C4.3, C11.5).
 *
 * A malformed key is refused without touching the database. A well-formed one is looked up by
 * its SHA-256 in an LRU cache (valid keys for CLOUD_AUTH_CACHE_TTL_MS, unknown ones for
 * CLOUD_AUTH_NEGATIVE_TTL_MS), then in the control schema; concurrent misses for one key share
 * one query. When the database can't be read, a key seen before keeps working (even past its
 * TTL), and an unseen one gets 503 service_unavailable with Retry-After: 5.
 */
export class CloudKeyAuthenticator implements Authenticator {
  readonly #cache: TtlLruCache<string, CloudPrincipal | null>;
  readonly #inflight = new Map<string, Promise<CloudPrincipal | null>>();
  /** Grows with every invalidation: a lookup that started before one must not be cached after it. */
  #epoch = 0;

  constructor(private readonly opts: CloudKeyAuthenticatorOptions) {
    this.#cache = new TtlLruCache(opts.cacheMax, opts.now);
  }

  rejection(): RoutyError {
    return invalidCloudApiKey(this.opts.appUrl);
  }

  /** The display prefix of a well-formed key (shown in the dashboard anyway); nothing of any other string. */
  describeRejected(token: string): Record<string, unknown> {
    return API_KEY_PATTERN.test(token) ? { keyPrefix: displayPrefix(token) } : { malformedKey: true };
  }

  async authenticate(token: string): Promise<CloudPrincipal | null> {
    const shortForm = apiKeyShortForm(token);
    if (!shortForm) return null;
    const keyHash = sha256Hex(token);
    const cached = this.#cache.get(keyHash);
    if (cached !== undefined) return cached;

    let pending = this.#inflight.get(keyHash);
    if (!pending) {
      const load = this.#load(keyHash, shortForm).finally(() => {
        if (this.#inflight.get(keyHash) === load) this.#inflight.delete(keyHash);
      });
      this.#inflight.set(keyHash, (pending = load));
    }
    return pending;
  }

  /**
   * Drop cached keys (control notifications): all, or those matching. Returns the projects of the
   * dropped keys. Lookups already running are not joined by later requests, and not cached.
   */
  invalidate(match: (p: CloudPrincipal | null, keyHash: string) => boolean = () => true): Set<string> {
    this.#epoch += 1;
    this.#inflight.clear();
    const projects = new Set<string>();
    this.#cache.deleteWhere((p, keyHash) => {
      if (!match(p, keyHash)) return false;
      if (p) projects.add(p.projectId);
      return true;
    });
    return projects;
  }

  async #load(keyHash: string, shortForm: string): Promise<CloudPrincipal | null> {
    let row: KeyRow | null;
    const epoch = this.#epoch;
    try {
      row = await this.opts.lookup.findByHash(keyHash);
    } catch (err) {
      const stale = this.#cache.getStale(keyHash);
      // Only the error's message: the query's parameters (the hash) must not reach the logs.
      this.opts.logger.warn({ err: err instanceof Error ? err.message : String(err), servedFromCache: !!stale }, "cloud auth: key lookup failed");
      if (stale) return stale;
      throw keyVerificationUnavailable();
    }
    const principal = row ? this.#toPrincipal(row, shortForm) : null;
    if (epoch === this.#epoch) this.#cache.set(keyHash, principal, principal ? this.opts.positiveTtlMs : this.opts.negativeTtlMs);
    return principal;
  }

  #toPrincipal(row: KeyRow, shortForm: string): CloudPrincipal | null {
    const environment = row.environment as EnvironmentName;
    if (ENVIRONMENT_SHORT_FORMS[environment] !== shortForm) {
      // C5: a key whose prefix doesn't match its row's environment is invalid.
      this.opts.logger.error({ key_id: row.key_id, environment: row.environment, keyEnvironment: shortForm }, "cloud auth: key prefix does not match its environment");
      return null;
    }
    if (!isOneOf(PLANS, row.effective_plan) || !isOneOf(MODES, row.mode) || !isOneOf(STRATEGIES, row.strategy)) {
      this.opts.logger.error({ key_id: row.key_id, plan: row.effective_plan, mode: row.mode, strategy: row.strategy }, "cloud auth: unexpected values in the control schema");
      return null;
    }
    const plan: Plan = row.effective_plan;
    return {
      kind: "cloud",
      keyId: row.key_id,
      orgId: row.org_id,
      projectId: row.project_id,
      projectSlug: row.project_slug,
      environmentId: row.environment_id,
      environment,
      effectivePlan: plan,
      mode: row.mode,
      strategy: row.strategy,
      dailySpendCapUsd: row.daily_spend_cap_usd === null ? null : Number(row.daily_spend_cap_usd),
      dailyRequestLimit: effectiveDailyRequestLimit(plan, row.daily_request_limit),
    };
  }
}
