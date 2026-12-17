import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { CloudAnalyticsService, decodeCursor, OVERVIEW_WINDOWS } from "../../analytics/cloud-analytics.service.js";
import { capabilities } from "../../cloud/capabilities.js";
import type { Catalogue } from "../../cloud/catalogue.js";
import { extractBearerToken } from "../middleware/authentication.js";

/**
 * The internal API the dashboard calls (contract C12), under /internal/v1. Registered only in
 * cloud mode. It has its own token (ROUTY_INTERNAL_TOKEN), its own error body
 * (`{"error":{"code","message"}}`) and no tenant: the dashboard has already checked that its
 * user may see the project.
 */

export interface InternalRouteDeps {
  /** ROUTY_INTERNAL_TOKEN */
  token: string;
  catalogue: Catalogue;
  analytics: CloudAnalyticsService;
}

/** Any error this API answers with; `status` and `code` go to the dashboard. */
class InternalApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Control ids are lowercase uuids of any version. */
const uuid = z.guid("must be a uuid").transform((s) => s.toLowerCase());
const day = z.iso.date("must be a date, YYYY-MM-DD");
/** Tags and model names as stored; a longer value can't match anything. */
const text = z.string().min(1).max(256);

const projectParams = z.object({ project_id: uuid });
const dayQuery = z.object({ day: day.optional() });
const overviewQuery = z.object({ window: z.enum(OVERVIEW_WINDOWS).default("24h"), environment_id: uuid.optional() });
const requestsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z
    .string()
    .transform((c, ctx) => decodeCursor(c) ?? (ctx.addIssue({ code: "custom", message: "is not a cursor this API returned" }), z.NEVER))
    .optional(),
  environment_id: uuid.optional(),
  model: text.optional(),
  status: z.enum(["success", "error"]).optional(),
  tag: text.optional(),
});

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new InternalApiError(400, "invalid_request", r.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; "));
}

const send = (reply: FastifyReply, status: number, code: string, message: string) => void reply.code(status).send({ error: { code, message } });

export function registerInternalRoutes(app: FastifyInstance, deps: InternalRouteDeps): Promise<void> {
  const expected = digest(deps.token);
  const { analytics, catalogue } = deps;

  const plugin = async (internal: FastifyInstance) => {
    // onRequest: before the body is read, and also for paths that don't exist.
    internal.addHook("onRequest", async (request) => {
      // Fixed-length digests, so the comparison's timing says nothing about the token.
      const token = extractBearerToken(request.headers.authorization);
      if (!token || !timingSafeEqual(digest(token), expected)) {
        request.log.warn("internal API: rejected token");
        throw new InternalApiError(401, "unauthorized", "Missing or wrong internal token.");
      }
    });
    internal.setErrorHandler((err: Error & { statusCode?: number }, request: FastifyRequest, reply) => {
      if (err instanceof InternalApiError) return send(reply, err.status, err.code, err.message);
      if (err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 500) return send(reply, 400, "invalid_request", "Malformed request.");
      // Only the message: a database error object can carry query parameters.
      request.log.error({ err: err.message }, "internal API: request failed");
      return send(reply, 500, "internal_error", "The gateway could not answer this request.");
    });
    internal.setNotFoundHandler((request, reply) => send(reply, 404, "not_found", `No route ${request.method} ${request.url.split("?")[0]}`));
    internal.addHook("onSend", async (_request, reply) => {
      void reply.header("cache-control", "no-store");
    });

    const projectOf = (request: FastifyRequest) => parse(projectParams, request.params).project_id;

    internal.get("/capabilities", async () => capabilities());

    internal.get("/catalogue", async () => ({
      models: catalogue.enabled().map((e) => {
        const p = catalogue.pricingOf(e);
        return {
          id: e.id,
          aliases: e.aliases,
          provider: e.provider,
          display_name: e.displayName,
          input_usd_per_mtok: p?.inputPerMillionTokens ?? null,
          output_usd_per_mtok: p?.outputPerMillionTokens ?? null,
          cached_input_usd_per_mtok: p?.cacheReadPerMillionTokens ?? null,
          cache_write_usd_per_mtok: p?.cacheWritePerMillionTokens ?? null,
          price_verified_at: p?.verifiedAt ?? null,
          capabilities: { streaming: e.capabilities.streaming, tools: e.capabilities.toolCalling, json: e.capabilities.jsonMode, vision: e.capabilities.vision },
          routable: e.routing.routable,
        };
      }),
    }));

    internal.get("/projects/:project_id/usage", async (request) => analytics.usage(projectOf(request), parse(dayQuery, request.query).day ?? analytics.today()));

    internal.get("/projects/:project_id/overview", async (request) => {
      const q = parse(overviewQuery, request.query);
      return analytics.overview(projectOf(request), q.window, q.environment_id);
    });

    internal.get("/projects/:project_id/requests", async (request) => {
      const q = parse(requestsQuery, request.query);
      return analytics.requests(projectOf(request), { limit: q.limit, cursor: q.cursor, environmentId: q.environment_id, model: q.model, status: q.status, tag: q.tag });
    });

    internal.get("/projects/:project_id/keys-usage", async (request) => analytics.keysUsage(projectOf(request)));

    internal.delete("/projects/:project_id/data", async (request, reply) => {
      const projectId = projectOf(request);
      await analytics.requestPurge(projectId);
      request.log.info({ project_id: projectId }, "internal API: project data purge requested");
      return reply.code(202).send({ accepted: true });
    });

    internal.get("/admin/usage", async (request) => analytics.adminUsage(parse(dayQuery, request.query).day ?? analytics.today()));
  };
  return Promise.resolve(app.register(plugin, { prefix: "/internal/v1" })).then(() => undefined);
}
