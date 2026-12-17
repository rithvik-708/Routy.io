import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CloudPrincipal } from "../middleware/authentication.js";
import type { UsageCounter } from "../../cloud/usage-counter.js";
import { PROVIDER_PRESETS } from "../../cloud/provider-presets.js";
import { AUTO_MODEL_IDS } from "../../cloud/resolve-model.js";
import type { TenantRuntime } from "../../cloud/tenant-runtime.js";
import type { ModelConfig } from "../../core/models/model.types.js";
import { modelNotFound, notFoundRoute, providerNotConfigured } from "../../utils/errors.js";
import { toAutoModelObject, toModelObject } from "../serializers/openai.js";

/** Routy Cloud routes that differ from self-hosted ones: per-tenant /v1/models and the /v1/* proxy. */

function cloudPrincipal(request: FastifyRequest): CloudPrincipal {
  const p = request.principal;
  // The v1 auth hook runs first; a static principal can't reach a cloud route.
  if (p?.kind !== "cloud") throw notFoundRoute(request.method, request.url);
  return p;
}

export interface CloudModelsRouteDeps {
  tenants: TenantRuntime;
  startedAt: number;
}

/**
 * GET /v1/models in cloud mode (C11.2): the enabled catalogue models whose provider has an
 * active credential in this key's scope, in catalogue order (`owned_by` = the credential's
 * slug), then "auto" when the plan is Pro or Enterprise.
 */
export function registerCloudModelsRoutes(app: FastifyInstance, deps: CloudModelsRouteDeps): void {
  const created = Math.floor(deps.startedAt / 1000);
  const listFor = async (request: FastifyRequest) => {
    const principal = cloudPrincipal(request);
    const ctx = await deps.tenants.contextFor(principal);
    const slugByProvider = new Map<string, string>();
    for (const c of ctx.credentials) if (!slugByProvider.has(c.provider)) slugByProvider.set(c.provider, c.slug);
    const models: ModelConfig[] = deps.tenants.catalogue
      .enabled()
      .filter((e) => slugByProvider.has(e.provider))
      .map((e) => deps.tenants.catalogue.toModelConfig(e, slugByProvider.get(e.provider)!));
    const auto = principal.effectivePlan !== "free" && models.length > 0 ? toAutoModelObject([...AUTO_MODEL_IDS], models, created) : null;
    return { models, auto };
  };

  app.get("/v1/models", async (request) => {
    const { models, auto } = await listFor(request);
    return { object: "list", data: [...models.map((m) => toModelObject(m, created)), ...(auto ? [auto] : [])] };
  });

  app.get<{ Params: { "*": string } }>("/v1/models/*", async (request) => {
    const id = request.params["*"];
    const { models, auto } = await listFor(request);
    if (AUTO_MODEL_IDS.includes(id)) {
      if (!auto) throw modelNotFound(id);
      return auto;
    }
    const m = models.find((x) => x.id === id || x.aliases.includes(id));
    if (!m) throw modelNotFound(id);
    return toModelObject(m, created);
  });
}

/** Never forwarded upstream: the client's Routy key, hop-by-hop headers, and what fetch recomputes. */
const DROP_REQUEST_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
  // fetch negotiates (and transparently decodes) compression itself.
  "accept-encoding",
]);

/** Not copied back: hop-by-hop, and the encoding/length of a body fetch has already decoded. */
const DROP_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "content-encoding", "content-length"]);

export interface CloudProxyRouteDeps {
  tenants: TenantRuntime;
  usage: UsageCounter;
  /** REQUEST_TIMEOUT_MS: longest wait for the upstream's response headers. */
  timeoutMs: number;
}

/**
 * Proxied, not analysed (C11.2): any other /v1/* path, any method, goes unchanged to the
 * scope's `openai` credential, or its `anthropic` one when the request has an
 * `anthropic-version` header. Body and response stream through untouched (multipart uploads,
 * audio). No per-request row: only a `proxied_requests` daily count, outside the daily limit; a
 * project already blocked by the limit is refused here too. Must be registered in its
 * own plugin (it replaces the body parsers there) under the tenant auth hook.
 */
export async function registerCloudProxyRoute(app: FastifyInstance, deps: CloudProxyRouteDeps): Promise<void> {
  // Leave every body unread: it is streamed upstream as is.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", (_request, _payload, done) => done(null, undefined));

  app.all("/v1/*", async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = cloudPrincipal(request);
    await deps.usage.ready(principal);
    try {
      deps.usage.assertNotBlocked(principal, deps.tenants.appUrl);
    } catch (err) {
      void reply.headers({ "x-routy-environment": principal.environment, "x-routy-limit": "blocked", "x-routy-analysed": "false" });
      throw err;
    }
    const ctx = await deps.tenants.contextFor(principal);
    const target = request.headers["anthropic-version"] !== undefined ? "anthropic" : "openai";
    const credential = ctx.credentials.find((c) => c.provider === target);
    if (!credential) throw providerNotConfigured(ctx.appUrl, PROVIDER_PRESETS[target].displayName, principal.projectSlug);
    const provider = ctx.provider(credential);

    const headers = new Headers();
    for (const [k, v] of Object.entries(request.headers)) {
      if (v === undefined || DROP_REQUEST_HEADERS.has(k) || k.startsWith("x-routy-")) continue;
      for (const item of Array.isArray(v) ? v : [v]) headers.append(k, item);
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";

    // Ends the upstream call when the client leaves, or when no headers came back in time.
    const abort = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) abort.abort(new Error("client disconnected"));
    };
    reply.raw.on("close", onClose);
    const headerTimer = setTimeout(() => abort.abort(new Error("upstream timeout")), deps.timeoutMs);
    const started = performance.now();
    let res: Response;
    try {
      res = await provider.forward(request.url.slice("/v1".length), {
        method: request.method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(request.raw) as ReadableStream<Uint8Array>, duplex: "half" } : {}),
        signal: abort.signal,
      } as RequestInit);
    } finally {
      clearTimeout(headerTimer);
    }

    deps.usage.countProxied(principal);
    request.log.info({ path: request.url.split("?")[0], provider: credential.slug, status: res.status, latencyMs: Math.round(performance.now() - started) }, "proxied request");

    void reply.code(res.status);
    res.headers.forEach((value, key) => {
      if (!DROP_RESPONSE_HEADERS.has(key)) void reply.header(key, value);
    });
    return reply.send(res.body ? Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>) : null);
  });
}
