import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { RoutingAnalyticsService } from "../../analytics/routing-analytics.service.js";
import { analyticsUnavailable, invalidRequest } from "../../utils/errors.js";

const filterSchema = z
  .object({
    since: z.iso.datetime({ offset: true }).optional(),
    until: z.iso.datetime({ offset: true }).optional(),
    mode: z.enum(["intelligent", "shadow"]).optional(),
  })
  .strict();

const decisionsSchema = filterSchema
  .extend({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().regex(/^\d{1,18}$/).optional(),
  })
  .strict();

function parse<T extends z.ZodType>(schema: T, query: unknown): z.infer<T> {
  const r = schema.safeParse(query ?? {});
  if (!r.success) {
    const i = r.error.issues[0]!;
    throw invalidRequest(`Invalid query: ${i.path.join(".") || "(root)"} ${i.message}`, i.path.join(".") || null);
  }
  return r.data;
}

const toFilter = (q: z.infer<typeof filterSchema>) => ({
  since: q.since ? new Date(q.since) : undefined,
  until: q.until ? new Date(q.until) : undefined,
  mode: q.mode,
});

/** Internal analytics (admin-authenticated). 503 without the PostgreSQL sink. */
export function registerRoutingAnalyticsRoutes(app: FastifyInstance, deps: { analytics: RoutingAnalyticsService | null }): void {
  const svc = () => {
    if (!deps.analytics) throw analyticsUnavailable();
    return deps.analytics;
  };
  app.get("/v1/analytics/routing/summary", async (request) => svc().summary(toFilter(parse(filterSchema, request.query))));
  app.get("/v1/analytics/routing/models", async (request) => svc().models(toFilter(parse(filterSchema, request.query))));
  app.get("/v1/analytics/routing/decisions", async (request) => {
    const q = parse(decisionsSchema, request.query);
    return svc().decisions({ ...toFilter(q), limit: q.limit, cursor: q.cursor ? Number(q.cursor) : undefined });
  });
}
