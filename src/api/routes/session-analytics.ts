import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SessionAnalyticsService } from "../../analytics/session-analytics.service.js";
import { NoEligibleModelError } from "../../core/routing/routing.engine.js";
import type { RoutingService } from "../../core/routing/routing.service.js";
import { buildSessionContext } from "../../core/routing/session/session-context.js";
import type { SessionLease } from "../../core/sessions/session-manager.js";
import { invalidSession, resolveSessionRef, SESSION_ID_PATTERN } from "../../core/sessions/session-id.js";
import { analyticsUnavailable, invalidRequest, RoutyError, toRoutyError } from "../../utils/errors.js";
import { newDecisionId } from "../../utils/ids.js";
import { parseChatCompletionRequest, toModelParameters, toNormalizedMessages, toToolChoice, toToolDefinitions } from "../schemas/chat-completion.schema.js";
import { toRoutingInput } from "./inference-route.js";
import { sessionsUnavailable } from "./sessions.js";

const windowSchema = z
  .object({
    since: z.iso.datetime({ offset: true }).optional(),
    until: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

const listSchema = windowSchema
  .extend({
    status: z.enum(["active", "expired", "terminated"]).optional(),
    model: z.string().min(1).max(128).optional(),
    affinity: z.enum(["strict", "adaptive", "disabled"]).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().regex(/^\d{1,18}$/).optional(),
  })
  .strict();

/** The decisions cursor carries its sort key (`<ms>.<number>.<id>`, `-` for null); a plain id is still accepted. */
const decisionsPageSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().regex(/^(\d{1,18}|(-|\d{1,15})\.(-|\d{1,10})\.\d{1,18})$/).optional(),
  })
  .strict();

const pageSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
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

const sessionParam = (params: unknown): string => {
  const id = (params as { sessionId: string }).sessionId;
  if (!SESSION_ID_PATTERN.test(id)) throw invalidSession("session id must be 1-128 characters of A-Z a-z 0-9 . _ : -", "sessionId");
  return id;
};

const notFound = (id: string) =>
  new RoutyError({ status: 404, type: "invalid_request_error", code: "session_not_found", param: "sessionId", message: `Session '${id}' does not exist.` });

/** Session analytics (admin-authenticated). 503 without the PostgreSQL sink, like routing analytics. */
export function registerSessionAnalyticsRoutes(app: FastifyInstance, deps: { analytics: SessionAnalyticsService | null }): void {
  const svc = () => {
    if (!deps.analytics) throw analyticsUnavailable();
    return deps.analytics;
  };
  const win = (q: z.infer<typeof windowSchema>) => ({ since: q.since ? new Date(q.since) : undefined, until: q.until ? new Date(q.until) : undefined });

  app.get("/v1/analytics/sessions/summary", async (request) => {
    const q = parse(windowSchema, request.query);
    return svc().summary(win(q));
  });

  app.get("/v1/analytics/sessions", async (request) => {
    const q = parse(listSchema, request.query);
    return svc().list({ ...win(q), status: q.status, model: q.model, affinity: q.affinity, limit: q.limit, cursor: q.cursor ? Number(q.cursor) : undefined });
  });

  app.get("/v1/analytics/sessions/:sessionId", async (request) => {
    const id = sessionParam(request.params);
    parse(z.object({}).strict(), request.query);
    const s = await svc().get(id);
    if (!s) throw notFound(id);
    return s;
  });

  app.get("/v1/analytics/sessions/:sessionId/decisions", async (request) => {
    const id = sessionParam(request.params);
    const q = parse(decisionsPageSchema, request.query);
    return svc().decisions(id, { limit: q.limit, cursor: q.cursor });
  });
}

/**
 * POST /v1/routing/session/explain: how the session's context changes a routing
 * decision, without executing inference or changing the session.
 */
export function registerSessionExplainRoute(app: FastifyInstance, deps: { routing: RoutingService }): void {
  app.post("/v1/routing/session/explain", async (request, reply) => {
    const body = parseChatCompletionRequest(request.body);
    const routing = deps.routing;
    const cfg = routing.config;
    const mgr = routing.sessions;
    if (!mgr || !cfg.session.enabled) throw sessionsUnavailable();
    const ref = resolveSessionRef({ bodySessionId: body.routing?.session_id, headers: request.headers, clientHeaders: cfg.session.clientHeaders });
    if (!ref) throw invalidSession("Send a session id (routing.session_id or X-Routy-Session-ID) to explain session-aware routing.", "routing.session_id");

    const model = cfg.autoModelIds[0]!;
    const inferenceReq = {
      model,
      messages: toNormalizedMessages(body),
      params: toModelParameters(body),
      ...(body.tools ? { tools: toToolDefinitions(body) } : {}),
      ...(body.tool_choice !== undefined ? { toolChoice: toToolChoice(body) } : {}),
      stream: body.stream === true,
    };
    const input = toRoutingInput(request.id, model, body.routing, inferenceReq);
    const resolved = routing.resolve(input);

    let state;
    try {
      state = await mgr.peek(ref.id);
    } catch (err) {
      request.log.warn({ err }, "session explain: store unavailable");
      throw sessionsUnavailable();
    }
    const snapshot = state ?? null;
    // Read-only "lease" over a copy of the state: nothing is committed or saved.
    const lease: SessionLease | null = snapshot
      ? { ref, state: snapshot, requestNumber: snapshot.requestCount + 1, revivedFrom: null, finished: true }
      : null;
    const ctx = lease
      ? buildSessionContext(lease, resolved.affinity, routing.config.session.switching.maxTurnLatencyMs)
      : {
          sessionId: ref.id,
          affinity: resolved.affinity,
          requestNumber: 1,
          completedRequests: 0,
          currentModel: null,
          turnsOnCurrentModel: 0,
          turnsSinceSwitch: null,
          consecutiveFailuresCurrent: 0,
          recentLatenciesCurrentMs: [],
          recentLatencyP50Ms: null,
          avgOutputTokens: null,
          outputSamples: 0,
          toolCallRate: 0,
          modelSwitches: 0,
          previousPhase: null,
          anchorComplexity: null,
        };
    try {
      const opts = { mode: "intelligent" as const, strategy: resolved.strategy };
      const withSession = await routing.engine.decide(routing.toRoutingRequest(input, resolved, ctx), { ...opts, decisionId: newDecisionId() });
      const without = await routing.engine.decide(routing.toRoutingRequest(input, resolved), { ...opts, decisionId: newDecisionId() });
      return {
        object: "routing.session_explanation",
        dry_run: true,
        session: snapshot
          ? {
              id: snapshot.sessionId,
              status: snapshot.status,
              known: true,
              current_model: snapshot.currentModel,
              current_phase: snapshot.currentPhase,
              request_count: snapshot.requestCount,
              model_switches: snapshot.modelSwitches,
            }
          : { id: ref.id, known: false },
        context: ctx,
        task_phase: withSession.taskPhase ?? null,
        affinity_outcome: withSession.session ?? null,
        selected_model: withSession.selectedModel,
        request_level_selected_model: without.selectedModel,
        session_changed_selection: withSession.selectedModel !== without.selectedModel,
        decision: withSession,
      };
    } catch (err) {
      if (err instanceof NoEligibleModelError) {
        const e = routing.refusalError(err);
        return reply.code(e.status).send({ object: "routing.session_explanation", dry_run: true, error: { code: e.code, message: e.message }, candidates: err.evaluations });
      }
      throw toRoutyError(err);
    }
  });
}
