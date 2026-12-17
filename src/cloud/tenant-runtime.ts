import type { Sql } from "postgres";
import type { CloudPrincipal } from "../api/middleware/authentication.js";
import type { CredentialKeyRing } from "../config/env.js";
import type { ModelConfig } from "../core/models/model.types.js";
import { AnthropicProvider } from "../core/providers/anthropic.provider.js";
import { NvidiaNimProvider } from "../core/providers/nvidia-nim.provider.js";
import { OpenAICompatibleProvider } from "../core/providers/openai-compatible.provider.js";
import type { ProviderLimits } from "../core/providers/provider-limiter.js";
import type { LLMProvider, ProviderCallOptions } from "../core/providers/provider.interface.js";
import type { NormalizedRequest, NormalizedResponse, NormalizedStreamEvent } from "../core/inference/inference.types.js";
import type { Logger } from "../observability/logger.js";
import {
  ProviderError,
  cloudModelNotFound,
  internalError,
  invalidRequest,
  keyVerificationUnavailable,
  providerCredentialUnreadable,
  tenantProviderRejectedKeyMessage,
} from "../utils/errors.js";
import { decryptCredential } from "./credential-crypto.js";
import { TtlLruCache } from "./lru-cache.js";
import { isProviderPresetId, PROVIDER_PRESETS, providerDisplayName, type ProviderPresetId } from "./provider-presets.js";
import { createGuardedFetch, noRedirectFetch } from "./ssrf-guard.js";

/** A `control.provider_credentials` row (contract C4.2), as the gateway reads it. */
export interface CredentialRow {
  id: string;
  project_id: string;
  environment_id: string | null;
  provider: string;
  slug: string;
  base_url: string | null;
  max_tokens_field: string | null;
  ciphertext: Buffer;
  iv: Buffer;
  auth_tag: Buffer;
  key_version: number;
  last4: string;
  updated_at: Date;
}

/** Where credential rows come from: the control schema in production, a stub in tests. */
export interface CredentialSource {
  /** The active credentials of a project usable from one environment (project-wide or that environment's). */
  activeCredentials(projectId: string, environmentId: string): Promise<CredentialRow[]>;
}

/** Contract C4.3's credential query, exactly. */
export class PostgresCredentialSource implements CredentialSource {
  constructor(private readonly sql: Sql) {}

  async activeCredentials(projectId: string, environmentId: string): Promise<CredentialRow[]> {
    const rows = await this.sql<(Omit<CredentialRow, "updated_at"> & { updated_at: Date | string })[]>`
      select * from control.provider_credentials
      where project_id = ${projectId} and status = 'active' and (environment_id is null or environment_id = ${environmentId})`;
    // The server's pool is shared with drizzle, which makes postgres.js return timestamps as strings.
    return rows.map((r) => ({ ...r, updated_at: new Date(r.updated_at) }));
  }
}

/** A credential in a request's scope. No key material: the ciphertext stays inside the runtime. */
export interface TenantCredential {
  id: string;
  provider: ProviderPresetId;
  slug: string;
  /** `{Provider}` in messages: the preset's name, or the slug for custom. */
  displayName: string;
  last4: string;
  /** Null = all environments of the project. */
  environmentId: string | null;
  updatedAt: Date;
}

/** Everything a request needs about its tenant, passed explicitly (no "current tenant" globals). */
export interface TenantContext {
  readonly principal: CloudPrincipal;
  /** Active credentials in scope, one per slug (an environment-specific row beats a project-wide one). */
  readonly credentials: readonly TenantCredential[];
  /** The provider instance holding this credential's key. Throws 502 provider_credential_unreadable. */
  provider(credential: TenantCredential): LLMProvider;
  /** False for 60 s after the upstream rejected the saved key, so routing doesn't pick it. */
  isHealthy(credentialId: string): boolean;
  /** ROUTY_DASHBOARD_URL, for messages. */
  readonly appUrl: string;
}

/** The model to call and where: what InferenceService needs for a tenant request. */
export interface TenantTarget {
  model: ModelConfig;
  credential: TenantCredential;
  provider: LLMProvider;
  /** Health is tracked per credential (and per credential and model), never across tenants. */
  healthKey: string;
  modelHealthKey: string;
}

/** C4.3: when two rows share a slug, the environment-specific one wins. */
export function inScope(rows: readonly CredentialRow[], logger?: Logger): TenantCredential[] {
  const bySlug = new Map<string, CredentialRow>();
  for (const r of rows) {
    if (!isProviderPresetId(r.provider)) {
      logger?.error({ credential_id: r.id, provider: r.provider }, "cloud: credential with an unknown provider ignored");
      continue;
    }
    const seen = bySlug.get(r.slug);
    if (!seen || (seen.environment_id === null && r.environment_id !== null)) bySlug.set(r.slug, r);
  }
  return [...bySlug.values()].map((r) => ({
    id: r.id,
    provider: r.provider as ProviderPresetId,
    slug: r.slug,
    displayName: providerDisplayName(r.provider as ProviderPresetId, r.slug),
    last4: r.last4,
    environmentId: r.environment_id,
    updatedAt: r.updated_at,
  }));
}

/**
 * The model a tenant request goes to. GW-2 implements C11.6 rules 2 and 5:
 *  - `{slug}/{model}` where the scope has a credential with that slug → that credential, model as given;
 *  - the scope has exactly one credential → the model, unchanged, to it.
 * The catalogue, aliases and prefix rules (rules 3 and 4) and "auto" come with GW-3 and GW-4.
 */
export function resolveTenantModel(requested: string, ctx: TenantContext): { credential: TenantCredential; upstreamModel: string } {
  if (requested === "auto" || requested === "routy/auto") {
    throw invalidRequest('Automatic routing (model "auto") is not available in Routy Cloud yet. Name a model.', "model", "model_not_found");
  }
  const slash = /^([a-z0-9-]+)\/(.+)$/.exec(requested);
  if (slash) {
    const credential = ctx.credentials.find((c) => c.slug === slash[1]);
    if (credential) return { credential, upstreamModel: slash[2]! };
  }
  if (ctx.credentials.length === 1) return { credential: ctx.credentials[0]!, upstreamModel: requested };
  throw cloudModelNotFound(ctx.appUrl, ctx.principal.projectSlug, requested);
}

/** A model forwarded unchanged: no catalogue entry, so no price, and the upstream decides what it supports. */
function forwardedModel(requested: string, credential: TenantCredential, upstreamModel: string): ModelConfig {
  return {
    id: requested,
    aliases: [],
    providerId: credential.slug,
    providerModelId: upstreamModel,
    capabilities: { streaming: true, toolCalling: true, jsonMode: true, vision: true, documents: credential.provider === "anthropic" },
    pricing: null,
    enabled: true,
  };
}

/**
 * Wraps a tenant's provider so that nothing it throws carries the key: errors are rebuilt
 * without `cause` (which can hold request options) and with the key scrubbed from the
 * message. An upstream 401/403 gets the cloud message and marks the credential unhealthy.
 */
class TenantProvider implements LLMProvider {
  readonly id: string;
  readonly kind: string;

  constructor(
    private readonly inner: LLMProvider,
    private readonly secret: string,
    private readonly authMessage: string,
    private readonly onAuthFailure: () => void,
    private readonly logger: Logger,
  ) {
    this.id = inner.id;
    this.kind = inner.kind;
  }

  async generate(request: NormalizedRequest, options: ProviderCallOptions): Promise<NormalizedResponse> {
    try {
      return await this.inner.generate(request, options);
    } catch (err) {
      throw this.clean(err);
    }
  }

  async *stream(request: NormalizedRequest, options: ProviderCallOptions): AsyncIterable<NormalizedStreamEvent> {
    try {
      for await (const ev of this.inner.stream(request, options)) yield ev;
    } catch (err) {
      throw this.clean(err);
    }
  }

  private scrub(text: string): string {
    return this.secret.length >= 4 ? text.split(this.secret).join("[REDACTED]") : text;
  }

  private clean(err: unknown): Error {
    if (err instanceof ProviderError) {
      if (err.kind === "auth") this.onAuthFailure();
      return new ProviderError({
        kind: err.kind,
        providerId: err.providerId,
        upstreamStatus: err.upstreamStatus,
        message: err.kind === "auth" ? this.authMessage : this.scrub(err.message),
        retryAfterSeconds: err.retryAfterSeconds,
        ...(err.rateLimitScope ? { rateLimitScope: err.rateLimitScope } : {}),
      });
    }
    this.logger.error({ provider: this.id, err: this.scrub(err instanceof Error ? `${err.name}: ${err.message}` : String(err)) }, "cloud: unexpected error from a tenant provider");
    return internalError();
  }
}

export interface TenantRuntimeOptions {
  source: CredentialSource;
  keys: Pick<CredentialKeyRing, "get">;
  logger: Logger;
  /** ROUTY_DASHBOARD_URL */
  appUrl: string;
  /** REQUEST_TIMEOUT_MS, the adapters' default upstream timeout. */
  timeoutMs: number;
  /** PROVIDER_QUEUE_TIMEOUT_MS: longest wait while a credential is held by its own 429. */
  queueTimeoutMs: number;
  /** ROUTY_ALLOW_PRIVATE_UPSTREAMS: no address check, http allowed (dev and tests only). */
  allowPrivateUpstreams: boolean;
  /** CLOUD_CONFIG_CACHE_TTL_MS: how long a scope's credential list is reused. */
  credentialsTtlMs: number;
  /** CLOUD_PROVIDER_CACHE_MAX */
  providerCacheMax: number;
  /** Tests: the fetch under every tenant provider (redirects are still refused). */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const AUTH_FAILURE_COOLDOWN_MS = 60_000;
/** Provider instances live until evicted (LRU, or a change notification); this is just "forever". */
const PROVIDER_TTL_MS = 365 * 24 * 3_600_000;

type ProviderEntry = { provider: LLMProvider; projectId: string; credentialId: string } | { unreadable: true; projectId: string; credentialId: string };

/**
 * Tenant credentials and provider instances (GW-2).
 *
 * Credential lists are cached per (project, environment) for CLOUD_CONFIG_CACHE_TTL_MS.
 * Decrypted keys exist only inside provider instances, cached in an LRU keyed by
 * `credential_id:updated_at` (a replaced key has a new updated_at, so a new instance). Each
 * instance has its own limiter (an upstream 429's Retry-After holds only that credential),
 * and InferenceService tracks health per credential, so no tenant can affect another.
 */
export class TenantRuntime {
  readonly #credentials: TtlLruCache<string, { projectId: string; list: TenantCredential[]; rows: Map<string, CredentialRow> }>;
  readonly #providers: TtlLruCache<string, ProviderEntry>;
  readonly #unhealthyUntil = new Map<string, number>();
  readonly #now: () => number;

  constructor(private readonly opts: TenantRuntimeOptions) {
    this.#now = opts.now ?? Date.now;
    this.#credentials = new TtlLruCache(opts.providerCacheMax, this.#now);
    this.#providers = new TtlLruCache(opts.providerCacheMax, this.#now);
  }

  get appUrl(): string {
    return this.opts.appUrl;
  }

  async contextFor(principal: CloudPrincipal): Promise<TenantContext> {
    const scope = await this.#scope(principal);
    return {
      principal,
      credentials: scope.list,
      appUrl: this.opts.appUrl,
      provider: (credential) => this.#provider(principal, scope.rows.get(credential.id)!, credential),
      isHealthy: (id) => this.isHealthy(id),
    };
  }

  /** Where a tenant request goes (C11.6, GW-2 subset), with its provider instance. */
  target(ctx: TenantContext, requestedModel: string): TenantTarget {
    const { credential, upstreamModel } = resolveTenantModel(requestedModel, ctx);
    return {
      model: forwardedModel(requestedModel, credential, upstreamModel),
      credential,
      provider: ctx.provider(credential),
      healthKey: credential.id,
      modelHealthKey: `${credential.id}:${upstreamModel}`,
    };
  }

  isHealthy(credentialId: string): boolean {
    const until = this.#unhealthyUntil.get(credentialId);
    if (until === undefined) return true;
    if (until <= this.#now()) {
      this.#unhealthyUntil.delete(credentialId);
      return true;
    }
    return false;
  }

  /** `credential_changed` / `project_deleted` (wired to NOTIFY in GW-7): drop the project's credential lists and provider instances. */
  evictCredentials(projectId: string): void {
    this.#credentials.deleteWhere((v) => v.projectId === projectId);
    this.#providers.deleteWhere((v) => v.projectId === projectId);
  }

  /** Reconnect or unknown notification (GW-7): drop everything. */
  clear(): void {
    this.#credentials.clear();
    this.#providers.clear();
    this.#unhealthyUntil.clear();
  }

  async #scope(principal: CloudPrincipal) {
    const key = `${principal.projectId}:${principal.environmentId}`;
    const cached = this.#credentials.get(key);
    if (cached) return cached;
    let rows: CredentialRow[];
    try {
      rows = await this.opts.source.activeCredentials(principal.projectId, principal.environmentId);
    } catch (err) {
      const stale = this.#credentials.getStale(key);
      this.opts.logger.warn({ err: err instanceof Error ? err.message : String(err), servedFromCache: !!stale }, "cloud: credential lookup failed");
      if (stale) return stale;
      throw keyVerificationUnavailable();
    }
    const list = inScope(rows, this.opts.logger);
    const scope = { projectId: principal.projectId, list, rows: new Map(rows.map((r) => [r.id, r])) };
    this.#credentials.set(key, scope, this.opts.credentialsTtlMs);
    return scope;
  }

  #provider(principal: CloudPrincipal, row: CredentialRow, credential: TenantCredential): LLMProvider {
    const key = `${row.id}:${row.updated_at.toISOString()}`;
    let entry = this.#providers.get(key);
    if (!entry) {
      entry = this.#build(principal, row, credential);
      this.#providers.set(key, entry, PROVIDER_TTL_MS);
    }
    if ("unreadable" in entry) throw providerCredentialUnreadable(this.opts.appUrl, credential.displayName, principal.projectSlug);
    return entry.provider;
  }

  #build(principal: CloudPrincipal, row: CredentialRow, credential: TenantCredential): ProviderEntry {
    const ids = { projectId: row.project_id, credentialId: row.id };
    let apiKey: string;
    try {
      apiKey = decryptCredential(
        { id: row.id, projectId: row.project_id, ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag, keyVersion: row.key_version },
        this.opts.keys,
      );
    } catch (err) {
      // C6: the credential id only.
      this.opts.logger.error({ credential_id: row.id, reason: (err as { reason?: string }).reason ?? "unknown" }, "cloud: provider credential can't be decrypted");
      return { unreadable: true, ...ids };
    }
    const preset = PROVIDER_PRESETS[credential.provider];
    const baseUrl = credential.provider === "custom" ? row.base_url : preset.baseUrl;
    if (!baseUrl) {
      this.opts.logger.error({ credential_id: row.id }, "cloud: custom credential without a base URL");
      return { unreadable: true, ...ids };
    }
    const guarded = credential.provider === "custom" && !this.opts.allowPrivateUpstreams;
    const fetchImpl = noRedirectFetch(this.opts.fetchImpl ?? (guarded ? createGuardedFetch(credential.slug) : fetch), credential.slug);
    // Unlimited, but an upstream 429's Retry-After holds this credential (and only it).
    const limits: ProviderLimits = { maxConcurrent: 0, requestsPerMinute: 0, queueTimeoutMs: this.opts.queueTimeoutMs, holdOnRateLimit: true };
    const common = { baseUrl, apiKey, timeoutMs: this.opts.timeoutMs, fetchImpl, limits };
    let inner: LLMProvider;
    switch (preset.kind) {
      case "anthropic":
        inner = new AnthropicProvider({ id: credential.slug, ...common });
        break;
      case "nvidia-nim":
        inner = new NvidiaNimProvider(common);
        break;
      default: {
        const field = row.max_tokens_field === "max_completion_tokens" || row.max_tokens_field === "max_tokens" ? row.max_tokens_field : (preset.maxTokensField ?? "max_tokens");
        inner = new OpenAICompatibleProvider({ id: credential.slug, ...common, maxTokensField: field, supportsStreamUsage: true });
      }
    }
    const authMessage = tenantProviderRejectedKeyMessage(this.opts.appUrl, credential.displayName, credential.last4, principal.projectSlug);
    const onAuthFailure = () => this.#unhealthyUntil.set(row.id, this.#now() + AUTH_FAILURE_COOLDOWN_MS);
    return { provider: new TenantProvider(inner, apiKey, authMessage, onAuthFailure, this.opts.logger), ...ids };
  }
}
