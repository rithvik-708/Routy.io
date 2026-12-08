import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { InferenceTracker, type AttemptSnapshot } from "../../core/inference/inference.tracker.js";
import type { InferenceRequest, InferenceService, PreparedInference } from "../../core/inference/inference.service.js";
import type { NormalizedResponse, NormalizedStreamEvent } from "../../core/inference/inference.types.js";
import { isCutOffReply, LENGTH_TRUNCATION_CODE } from "../../core/inference/truncation.js";
import type { ModelConfig } from "../../core/models/model.types.js";
import { executeWithFallback, type FallbackStep, type ResultRejection } from "../../core/routing/reliability/routing-fallback.js";
import type { IntelligentPlan, RequestSession, ResolvedRouting, RoutingInput, RoutingService } from "../../core/routing/routing.service.js";
import { resolveSessionRef } from "../../core/sessions/session-id.js";
import type { ClientRoutingControls } from "../../core/routing/routing.types.js";
import { SseWriter } from "../../core/streaming/sse.js";
import type { TelemetryService } from "../../observability/telemetry.service.js";
import { ProviderError, toErrorEnvelope, toRoutyError, unsupportedParameter } from "../../utils/errors.js";
import { newCompletionId } from "../../utils/ids.js";
import {
  parseChatCompletionRequest,
  toModelParameters,
  toNormalizedMessages,
  toToolChoice,
  toToolDefinitions,
  type ChatCompletionRequest,
  type RoutingControls,
} from "../schemas/chat-completion.schema.js";
import { ChunkSerializer, toChatCompletion } from "../serializers/openai.js";
import { REQUEST_ID_HEADER } from "../middleware/request-id.js";

export interface ChatCompletionsRouteDeps {
  inference: InferenceService;
  telemetry: TelemetryService;
  logRequestContent: boolean;
  /** Optional: without it the route behaves exactly like Phase 1 (fixed mode only). */
  routing?: RoutingService;
}

/** Abort signal that fires if the client goes away before the response is finished. */
function clientDisconnectSignal(reply: FastifyReply): AbortController {
  const ac = new AbortController();
  reply.raw.on("close", () => {
    if (!reply.raw.writableFinished) ac.abort(new Error("client disconnected"));
  });
  return ac;
}

function routyHeaders(requestId: string, p: PreparedInference, routing: ResolvedRouting | null, session: RequestSession | null): Record<string, string> {
  return {
    [REQUEST_ID_HEADER]: requestId,
    "x-routy-model": p.model.id,
    "x-routy-provider": p.model.providerId,
    ...(routing ? { "x-routy-routing-mode": routing.mode } : {}),
    ...(routing?.decisionId ? { "x-routy-decision-id": routing.decisionId } : {}),
    ...(session ? { "x-routy-session-id": session.ref.id } : {}),
    ...(session?.action ? { "x-routy-session-action": session.action } : {}),
  };
}

export function toClientRoutingControls(r: RoutingControls | undefined): ClientRoutingControls | undefined {
  if (!r) return undefined;
  const out: ClientRoutingControls = {};
  if (r.mode !== undefined) out.mode = r.mode;
  if (r.strategy !== undefined) out.strategy = r.strategy;
  if (r.max_cost_usd !== undefined) out.maxCostUsd = r.max_cost_usd;
  if (r.max_latency_ms !== undefined) out.maxLatencyMs = r.max_latency_ms;
  if (r.min_quality_score !== undefined) out.minQualityScore = r.min_quality_score;
  if (r.preferred_providers !== undefined) out.preferredProviders = r.preferred_providers;
  if (r.excluded_providers !== undefined) out.excludedProviders = r.excluded_providers;
  if (r.excluded_models !== undefined) out.excludedModels = r.excluded_models;
  if (r.session_affinity !== undefined) out.sessionAffinity = r.session_affinity;
  return out;
}

export function toRoutingInput(requestId: string, body: ChatCompletionRequest, req: InferenceRequest): RoutingInput {
  return {
    requestId,
    model: body.model,
    messages: req.messages,
    tools: req.tools,
    toolChoice: req.toolChoice,
    responseFormat: req.params.responseFormat?.type,
    maxTokens: req.params.maxTokens,
    stream: req.stream,
    controls: toClientRoutingControls(body.routing),
  };
}

export function registerChatCompletionsRoute(app: FastifyInstance, deps: ChatCompletionsRouteDeps): void {
  app.post("/v1/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    const tracker = new InferenceTracker(request.id, deps.telemetry);
    const client = clientDisconnectSignal(reply);
    const rawModel = (request.body as { model?: unknown } | null)?.model;
    tracker.requestedModel = typeof rawModel === "string" ? rawModel.slice(0, 256) : "";

    let body: ChatCompletionRequest;
    let inferenceReq: InferenceRequest;
    let routing: ResolvedRouting | null = null;
    let routingInput: RoutingInput | null = null;
    let fixedPrepared: PreparedInference | null = null;
    let session: RequestSession | null = null;
    let plan: IntelligentPlan | null = null;
    let attemptModels: ModelConfig[];
    const chain: FallbackStep[] = [];
    try {
      body = parseChatCompletionRequest(request.body);
      tracker.streaming = body.stream === true;
      if (deps.logRequestContent) {
        // Debug-only content logging; disabled by default (LOG_REQUEST_CONTENT).
        request.log.debug({ messages: body.messages, tools: body.tools?.map((t) => t.function.name) }, "request content");
      }
      inferenceReq = {
        model: body.model,
        messages: toNormalizedMessages(body),
        params: toModelParameters(body),
        ...(body.tools ? { tools: toToolDefinitions(body) } : {}),
        ...(body.tool_choice !== undefined ? { toolChoice: toToolChoice(body) } : {}),
        ...(body.user !== undefined ? { user: body.user } : {}),
        stream: body.stream === true,
      };
      tracker.requestHadTools = (inferenceReq.tools?.length ?? 0) > 0;
      if (deps.routing) {
        routingInput = toRoutingInput(request.id, body, inferenceReq);
        routing = deps.routing.resolve(routingInput);
        const sessionCfg = deps.routing.config.session;
        const ref = sessionCfg.enabled
          ? resolveSessionRef({
              bodySessionId: body.routing?.session_id,
              headers: request.headers,
              clientHeaders: sessionCfg.clientHeaders,
              onIgnored: (h) => request.log.debug({ header: h }, "ignored malformed client session header"),
            })
          : null;
        if (ref) session = await deps.routing.beginSession(tracker, ref, routing, routingInput, body.routing?.session_metadata);
      } else if (body.routing !== undefined) {
        // Never silently ignore controls the gateway cannot honour.
        throw unsupportedParameter("routing", "routing is not enabled on this gateway");
      }

      if (routing?.mode === "intelligent") {
        plan = await deps.routing!.planIntelligent(routingInput!, routing, session);
        attemptModels = plan.models;
        tracker.metadata["routing"] = { decisionId: routing.decisionId, mode: routing.mode, strategy: routing.strategy };
        deps.routing!.attachIntelligent(tracker, routingInput!, routing, plan, () => chain, session);
        // Validate capabilities against the first choice up front (cannot fail for filtered candidates).
        fixedPrepared = deps.inference.prepareForModel(attemptModels[0]!, inferenceReq, tracker);
      } else {
        // Phase 1 path: the requested model, as is.
        fixedPrepared = deps.inference.prepare(inferenceReq, tracker);
        attemptModels = [fixedPrepared.model];
        if (routing?.mode === "shadow") {
          tracker.metadata["routing"] = { decisionId: routing.decisionId, mode: routing.mode, strategy: routing.strategy };
          deps.routing!.attachShadow(tracker, routingInput!, routing, fixedPrepared.model.id, session);
        } else {
          deps.routing?.attachFixed(tracker);
        }
      }
    } catch (err) {
      const e = toRoutyError(err);
      tracker.fail(e);
      throw e;
    }

    const fallbackEnabled = routing?.mode === "intelligent" && deps.routing!.config.fallback.enabled;
    const prepareAttempt = (model: ModelConfig, index: number): PreparedInference =>
      index === 0 && fixedPrepared ? fixedPrepared : deps.inference.prepareForModel(model, inferenceReq, tracker);
    const onFallback = (step: FallbackStep) => {
      const meta = tracker.metadata["routing"] as { cutOffModels?: string[] } | undefined;
      tracker.metadata["routing"] = {
        ...meta,
        fallbacks: chain.length,
        // Models whose reply was cut off and discarded (ids only): the session must not return to them.
        ...(step.errorCode === LENGTH_TRUNCATION_CODE ? { cutOffModels: [...(meta?.cutOffModels ?? []), step.fromModel] } : {}),
      };
      request.log.warn({ fromModel: step.fromModel, toModel: step.toModel, errorCode: step.errorCode }, "routing fallback before response start");
    };

    const id = newCompletionId();
    const created = Math.floor(Date.now() / 1000);

    // Non-streaming automatic routing: a cut-off agent reply has not reached the client
    // yet, so it can be discarded in favour of the next ranked model (never max_tokens).
    const truncationFallback = fallbackEnabled && deps.routing!.config.fallback.onTruncation && tracker.requestHadTools;
    const rejectCutOff = (r: { res: NormalizedResponse; snap?: AttemptSnapshot }): ResultRejection | null => {
      const { res } = r;
      const choice = res.choices[0];
      const cutOff = isCutOffReply({
        status: "success",
        finishReason: choice?.finishReason ?? null,
        toolCallCount: choice?.message.toolCalls?.length ?? 0,
        clientDisconnected: client.signal.aborted,
        requestHadTools: tracker.requestHadTools,
      });
      if (!cutOff) return null;
      // Discarded: measure the next attempt on its own, but keep this one's state in case
      // every later attempt fails and this reply is served after all.
      r.snap = tracker.takeAttempt();
      return { errorCode: LENGTH_TRUNCATION_CODE, errorKind: "length", discardedInputTokens: res.usage.inputTokens, discardedOutputTokens: res.usage.outputTokens };
    };

    if (!tracker.streaming) {
      try {
        const { result } = await executeWithFallback(
          attemptModels,
          async (model, i) => {
            const p = prepareAttempt(model, i);
            const res = await deps.inference.complete(p, tracker, client.signal);
            return { p, res } as { p: PreparedInference; res: NormalizedResponse; snap?: AttemptSnapshot };
          },
          {
            signal: client.signal,
            enabled: fallbackEnabled,
            onFallback: (s) => (chain.push(s), onFallback(s)),
            ...(truncationFallback ? { rejectResult: rejectCutOff } : {}),
          },
        );
        // A discarded reply served after all later attempts failed: report its own numbers.
        if (result.snap) tracker.restoreAttempt(result.snap);
        if (plan && routing) deps.routing!.noteFallbackForHeaders(session, routing, plan, chain, result.p.model.id);
        tracker.succeed(200);
        void reply.headers(routyHeaders(request.id, result.p, routing, session));
        return toChatCompletion(result.res, { id, created, model: result.p.model.id });
      } catch (err) {
        const e = toRoutyError(err);
        tracker.fail(e, { clientDisconnected: client.signal.aborted });
        throw e;
      }
    }

    // ---- Streaming -------------------------------------------------------------------
    let prepared: PreparedInference;
    let events: AsyncGenerator<NormalizedStreamEvent>;
    let first: IteratorResult<NormalizedStreamEvent>;
    try {
      // Wait for the upstream to accept the request before committing to a 200 SSE
      // response, so pre-stream failures still get a proper HTTP status (and, in
      // intelligent mode, can fall back to another model: nothing was sent yet).
      const { result } = await executeWithFallback(
        attemptModels,
        async (model, i) => {
          const p = prepareAttempt(model, i);
          const ev = deps.inference.stream(p, tracker, client.signal);
          return { p, ev, first: await ev.next() };
        },
        { signal: client.signal, enabled: fallbackEnabled, onFallback: (s) => (chain.push(s), onFallback(s)) },
      );
      prepared = result.p;
      events = result.ev;
      first = result.first;
      if (plan && routing) deps.routing!.noteFallbackForHeaders(session, routing, plan, chain, prepared.model.id);
    } catch (err) {
      const e = toRoutyError(err);
      tracker.fail(e, { clientDisconnected: client.signal.aborted });
      throw e;
    }

    // From here on bytes go to the client: no fallback, no retry, no provider switch.
    reply.hijack();
    const sse = new SseWriter(reply.raw);
    const serializer = new ChunkSerializer({
      id,
      created,
      model: prepared.model.id,
      includeUsage: body.stream_options?.include_usage === true,
    });
    sse.open(routyHeaders(request.id, prepared, routing, session));
    try {
      if (!first.done) {
        for (const chunk of serializer.serialize(first.value)) {
          await sse.send(chunk);
        }
        for await (const ev of events) {
          if (sse.isClosed) break;
          for (const chunk of serializer.serialize(ev)) await sse.send(chunk);
        }
      }
      if (sse.isClosed || client.signal.aborted) {
        // Client left; make sure the upstream is released.
        await events.return(undefined);
        tracker.fail(new ProviderError({ kind: "cancelled", providerId: prepared.model.providerId }), { clientDisconnected: true });
        return;
      }
      await sse.send("[DONE]");
      sse.end();
      tracker.succeed(200);
    } catch (err) {
      const e = toRoutyError(err);
      const disconnected = client.signal.aborted || sse.isClosed;
      tracker.fail(e, { clientDisconnected: disconnected });
      if (disconnected) {
        request.log.info({ errorCode: e.code }, "stream ended: client disconnected");
      } else {
        // Headers are already sent: report the error in-band, then close.
        request.log.warn({ errorCode: e.code }, "stream failed after start");
        await sse.send(toErrorEnvelope(e, request.id));
        sse.end();
      }
    }
  });
}
