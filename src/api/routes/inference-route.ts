import type { QualityChecker } from "../../core/routing/quality/quality-checker.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { InferenceTracker, type AttemptSnapshot } from "../../core/inference/inference.tracker.js";
import type { InferenceRequest, InferenceService, PreparedInference } from "../../core/inference/inference.service.js";
import type { FinishReason, MessageContent, NormalizedResponse, NormalizedStreamEvent, TokenUsage } from "../../core/inference/inference.types.js";
import { isCutOffReply, LENGTH_TRUNCATION_CODE } from "../../core/inference/truncation.js";
import { classifyContentStart, isToolCallAsText, TOOL_CALL_AS_TEXT_CODE } from "../../core/inference/text-tool-call.js";
import type { ModelConfig } from "../../core/models/model.types.js";
import { executeWithFallback, type FallbackStep, type ResultRejection } from "../../core/routing/reliability/routing-fallback.js";
import type { IntelligentPlan, RequestSession, ResolvedRouting, RoutingInput, RoutingService } from "../../core/routing/routing.service.js";
import { resolveSessionRef } from "../../core/sessions/session-id.js";
import { routingExecutes, type ClientRoutingControls } from "../../core/routing/routing.types.js";
import { SseWriter } from "../../core/streaming/sse.js";
import type { TelemetryService } from "../../observability/telemetry.service.js";
import { ProviderError, serverShuttingDown, toRoutyError, unsupportedParameter } from "../../utils/errors.js";
import type { RoutingControls } from "../schemas/chat-completion.schema.js";
import type { ApiFormat, ParsedWireRequest, WireAdapter } from "../adapters/wire-adapter.js";
import { parseTag, TAG_HEADER } from "../../cloud/tags.js";
import { REQUEST_ID_HEADER } from "../middleware/request-id.js";
import type { SpendGuard } from "../../core/limits/spend-guard.js";
import type { CloudAdmission, CloudInference, CloudRequest } from "../../cloud/cloud-inference.js";

export interface InferenceRouteDeps {
  inference: InferenceService;
  telemetry: TelemetryService;
  logRequestContent: boolean;
  /** Optional: without it the route behaves exactly like Phase 1 (fixed mode only). */
  routing?: RoutingService;
  /**
   * Streaming: the longest time the response is held back waiting for the upstream's first
   * data event (keep-alives do not count). After it, the response opens anyway and the
   * stream goes on without fallback. Set it above the provider's own limits (the server
   * uses firstDataHoldMsFor: twice REQUEST_TIMEOUT_MS, and past every per-model firstByteMs), so a real stall still times out and falls back first.
   * Defaults to 120 s.
   */
  firstDataHoldMs?: number;
  /** Aborted when the server ends in-flight requests during shutdown. */
  shutdownSignal?: AbortSignal;
  /**
   * Streaming: longest wait for a client that has stopped reading (socket backpressured)
   * before the connection is dropped and the upstream released. Defaults to 60 s.
   */
  clientStallMs?: number;
  /** Daily spend cap (ROUTY_DAILY_SPEND_CAP_USD). */
  spendGuard?: SpendGuard;
  /**
   * Kill switch (ROUTY_PASSTHROUGH): no routing, shadow, fallback or sessions; the named model is
   * used as is and "auto" goes to routing.safeDefaultModel. Routing controls are ignored, not
   * rejected, so turning it on never breaks a client.
   */
  passthrough?: boolean;
  /** Live quality checks (routing.quality.live, #139): a sample of routed answers is judged off the request path. */
  qualityChecker?: QualityChecker;
  /** Routy Cloud: each request's tenant decides its mode, credential, routing and sessions. */
  cloud?: CloudInference;
}

/** Longest served answer kept in memory for a quality check. */
const QUALITY_CHECK_MAX_CHARS = 200_000;

const DEFAULT_FIRST_DATA_HOLD_MS = 120_000;

/** Abort signal that fires if the client goes away before the response is finished. */
function clientDisconnectSignal(reply: FastifyReply): AbortController {
  const ac = new AbortController();
  reply.raw.on("close", () => {
    if (!reply.raw.writableFinished) ac.abort(new Error("client disconnected"));
  });
  return ac;
}

function routyHeaders(requestId: string, p: PreparedInference, routing: ResolvedRouting | null, session: RequestSession | null, admission: CloudAdmission | null): Record<string, string> {
  return {
    ...admission?.headers,
    [REQUEST_ID_HEADER]: requestId,
    "x-routy-model": p.model.id,
    "x-routy-provider": p.model.providerId,
    ...(routing ? { "x-routy-routing-mode": routing.mode } : {}),
    // Over the daily limit there is no decision row to refer to.
    ...(routing?.decisionId && admission?.analysed !== false ? { "x-routy-decision-id": routing.decisionId } : {}),
    ...(session ? { "x-routy-session-id": session.ref.clientId ?? session.ref.id } : {}),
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
  if (r.fallback_models !== undefined) out.fallbackModels = r.fallback_models;
  if (r.session_affinity !== undefined) out.sessionAffinity = r.session_affinity;
  return out;
}

export function toRoutingInput(
  requestId: string,
  model: string,
  controls: RoutingControls | undefined,
  req: InferenceRequest,
  apiFormat: ApiFormat = "chat_completions",
): RoutingInput {
  return {
    requestId,
    model,
    messages: req.messages,
    tools: req.tools,
    toolChoice: req.toolChoice,
    responseFormat: req.params.responseFormat?.type,
    maxTokens: req.params.maxTokens,
    stream: req.stream,
    controls: toClientRoutingControls(controls),
    apiFormat,
    ...(req.anthropicNative?.hasDocuments ? { requiresDocuments: true } : {}),
    ...(req.anthropicNative?.usesPromptCache ? { usesPromptCache: true } : {}),
  };
}

interface HeldStream {
  buffered: NormalizedStreamEvent[];
  done: boolean;
  pending?: Promise<IteratorResult<NormalizedStreamEvent>>;
  /** Reasoning was held for holdReasoningMs without any content or tool call (nothing sent). */
  reasoningTimedOut?: boolean;
}

/**
 * Read a provider stream up to the point where the response must be committed, so the
 * caller can still fall back while nothing has been sent. Events read so far are returned
 * for replay; `done` means the stream already ended.
 *
 * - The commit point is the first data event (anything after the initial `start`). With
 *   `holdReasoningMs` set (an agent turn that can still fall back, R-40), reasoning deltas
 *   do not count: reading goes on to the first content or tool-call delta, so a stall or a
 *   reasoning-only cut-off in the reasoning phase can still fall back. A reply that ends
 *   with reasoning only is read to its end (`done`).
 * - The wait for the first data event is bounded by `holdMs`, whatever keep-alives the
 *   upstream sends: past it, `pending` is the read still in flight and the caller commits
 *   the response anyway, so a client is never left without headers for longer than that.
 * - Once reasoning is being held, the bound is `holdReasoningMs` from the start of the
 *   attempt instead; past it, `reasoningTimedOut` is set and the caller abandons the attempt.
 */
async function untilCommit(
  ev: AsyncGenerator<NormalizedStreamEvent>,
  holdMs: number,
  holdReasoningMs: number | null,
  /** R-54: also hold content that starts like tool-call markup (needs holdReasoningMs). */
  holdMarkup = false,
): Promise<HeldStream> {
  const buffered: NormalizedStreamEvent[] = [];
  let content = "";
  const started = Date.now();
  const firstDataDeadline = started + holdMs;
  let reasoningDeadline: number | null = null;
  for (;;) {
    const deadline = reasoningDeadline ?? firstDataDeadline;
    const next = ev.next();
    let timer: NodeJS.Timeout | undefined;
    const held = new Promise<"held">((resolve) => (timer = setTimeout(() => resolve("held"), Math.max(0, deadline - Date.now()))));
    const r = await Promise.race([next, held]).finally(() => clearTimeout(timer));
    if (r === "held") {
      next.catch(() => {}); // awaited (or abandoned) by the caller; avoid an unhandled rejection meanwhile
      return reasoningDeadline !== null ? { buffered, done: false, pending: next, reasoningTimedOut: true } : { buffered, done: false, pending: next };
    }
    if (r.done) return { buffered, done: true };
    buffered.push(r.value);
    const type = r.value.type;
    if (type === "start" || type === "usage") continue;
    if (holdReasoningMs !== null && type === "reasoning_delta") {
      reasoningDeadline ??= started + holdReasoningMs;
      continue;
    }
    // R-54: content that starts with (or may still become) tool-call markup is held too, read to
    // the end if it is markup, so a tool call written as text can still fall back. Same bound.
    if (holdReasoningMs !== null && holdMarkup && type === "content_delta" && r.value.choiceIndex === 0) {
      content += r.value.text;
      if (classifyContentStart(content) !== "text") {
        reasoningDeadline ??= started + holdReasoningMs;
        continue;
      }
    }
    // A reply ending while only reasoning (or markup) was held: read on to the end (usage), still unsent.
    if (reasoningDeadline !== null && type === "finish") continue;
    return { buffered, done: false };
  }
}

/** Finish reason, tool calls, content and usage of a stream that ended before anything was sent. */
function heldReplySummary(events: readonly NormalizedStreamEvent[]): { finishReason: FinishReason | null; toolCalls: number; content: string; usage: TokenUsage | null } {
  let finishReason: FinishReason | null = null;
  let usage: TokenUsage | null = null;
  let content = "";
  const toolCalls = new Set<number>();
  for (const ev of events) {
    if (ev.type === "finish" && ev.choiceIndex === 0) finishReason = ev.finishReason;
    else if (ev.type === "usage") usage = ev.usage;
    else if (ev.type === "tool_call_delta" && ev.choiceIndex === 0) toolCalls.add(ev.index);
    else if (ev.type === "content_delta" && ev.choiceIndex === 0) content += ev.text;
  }
  return { finishReason, toolCalls: toolCalls.size, content, usage };
}

const contentText = (c: MessageContent | null | undefined): string =>
  typeof c === "string" ? c : c ? c.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n") : "";

/**
 * One inference endpoint: `adapter` parses its wire format into the normalized request and
 * serializes the result back; everything in between (routing, sessions, fallback, cut-off
 * handling, streaming commit rules, telemetry) is the same for every format.
 */
export function registerInferenceRoute<P extends ParsedWireRequest>(app: FastifyInstance, path: string, deps: InferenceRouteDeps, adapter: WireAdapter<P>): void {
  app.post(path, async (request: FastifyRequest, reply: FastifyReply) => {
    const tracker = new InferenceTracker(request.id, deps.telemetry);
    tracker.apiFormat = adapter.format;
    const client = clientDisconnectSignal(reply);
    // Upstream work stops when the client leaves or the server ends in-flight requests on shutdown.
    const work = deps.shutdownSignal ? AbortSignal.any([client.signal, deps.shutdownSignal]) : client.signal;
    const shuttingDown = () => deps.shutdownSignal?.aborted === true && !client.signal.aborted;
    const asRoutyError = (err: unknown) => (shuttingDown() ? serverShuttingDown() : toRoutyError(err));
    const rawModel = (request.body as { model?: unknown } | null)?.model;
    tracker.requestedModel = typeof rawModel === "string" ? rawModel.slice(0, 256) : "";
    const tenantPrincipal = request.principal?.kind === "cloud" ? request.principal : null;
    if (tenantPrincipal) {
      tracker.tenant = { projectId: tenantPrincipal.projectId, environmentId: tenantPrincipal.environmentId, apiKeyId: tenantPrincipal.keyId };
      const { tag, invalid } = parseTag(request.headers[TAG_HEADER]);
      tracker.tag = tag;
      // C11.3: ignored, not an error. Its value is not logged (it is whatever the client sent).
      if (invalid) request.log.warn({ header: TAG_HEADER }, "ignored an invalid x-routy-tag (1-64 characters of A-Z a-z 0-9 . _ : -)");
    }
    /** Routy Cloud: counted toward the daily limit, whatever happens next. */
    let admission: CloudAdmission | null = null;
    if (deps.cloud && tenantPrincipal) {
      const cloudDeps = deps.cloud;
      admission = await cloudDeps.admit(tenantPrincipal);
      tracker.analysed = admission.analysed;
      // Set now, so error responses carry them too (a stream writes its own headers below).
      void reply.headers(admission.headers);
      tracker.onFinish((t) => cloudDeps.finished(tenantPrincipal, t));
    }

    let parsed: P;
    let inferenceReq: InferenceRequest;
    let routing: ResolvedRouting | null = null;
    let routingInput: RoutingInput | null = null;
    let fixedPrepared: PreparedInference | null = null;
    let session: RequestSession | null = null;
    let plan: IntelligentPlan | null = null;
    let attemptModels: ModelConfig[];
    const chain: FallbackStep[] = [];
    /** Routy Cloud: how this tenant's request runs; null in selfhosted mode. */
    let cloud: CloudRequest | null = null;
    /** The routing service of this request: the tenant's in cloud mode (none in passthrough). */
    let router = deps.routing;
    try {
      if (admission) deps.cloud!.assertNotBlocked(tenantPrincipal!, admission);
      deps.spendGuard?.assertUnderCap();
      parsed = adapter.parse(request.body);
      tracker.streaming = parsed.stream;
      if (deps.logRequestContent) {
        // Debug-only content logging; disabled by default (LOG_REQUEST_CONTENT).
        request.log.debug(parsed.logContent(), "request content");
      }
      inferenceReq = parsed.inference;
      tracker.requestHadTools = (inferenceReq.tools?.length ?? 0) > 0;
      if (admission) {
        // Routy Cloud: the tenant's mode, credential, candidates and statistics, passed
        // explicitly from here on (no "current tenant" global).
        cloud = await deps.cloud!.prepare(tenantPrincipal!, admission, inferenceReq.model);
        router = cloud.routing ?? undefined;
      }
      if (cloud?.mode === "passthrough") {
        // Routing controls are ignored, not rejected, as with ROUTY_PASSTHROUGH.
        tracker.metadata["passthrough"] = true;
      } else if (!cloud && deps.passthrough) {
        tracker.metadata["passthrough"] = true;
        const cfg = deps.routing?.config;
        if (cfg?.enabled && cfg.autoModelIds.includes(inferenceReq.model)) {
          if (!cfg.safeDefaultModel) throw unsupportedParameter("model", `'${inferenceReq.model}' is unavailable while ROUTY_PASSTHROUGH is on and routing.safeDefaultModel is not set`);
          inferenceReq = { ...inferenceReq, model: cfg.safeDefaultModel };
        }
      } else if (router) {
        routingInput = toRoutingInput(request.id, parsed.model, parsed.routing, inferenceReq, adapter.format);
        if (tracker.tenant) routingInput.tenant = tracker.tenant;
        if (!tracker.analysed) routingInput.unrecorded = true;
        routing = router.resolve(routingInput, cloud?.overrides);
        const sessionCfg = router.config.session;
        const ref = sessionCfg.enabled
          ? resolveSessionRef({
              bodySessionId: parsed.routing?.session_id,
              headers: request.headers,
              clientHeaders: sessionCfg.clientHeaders,
              onIgnored: (h) => request.log.debug({ header: h }, "ignored malformed client session header"),
            })
          : null;
        if (ref) session = await router.beginSession(tracker, cloud ? cloud.sessionRef(ref) : ref, routing, routingInput, parsed.routing?.session_metadata);
        if (session) session.chain = () => chain;
      } else if (parsed.routing !== undefined) {
        // Never silently ignore controls the gateway cannot honour.
        throw unsupportedParameter("routing", "routing is not enabled on this gateway");
      }

      if (routing?.mode === "intelligent") {
        plan = await router!.planIntelligent(routingInput!, routing, session);
        attemptModels = plan.models;
        tracker.metadata["routing"] = { decisionId: routing.decisionId, mode: routing.mode, strategy: routing.strategy };
        router!.attachIntelligent(tracker, routingInput!, routing, plan, () => chain, session);
        // Validate capabilities against the first choice up front (cannot fail for filtered candidates).
        fixedPrepared = deps.inference.prepareForModel(attemptModels[0]!, inferenceReq, tracker, cloud?.targetFor(attemptModels[0]!));
      } else if (routing?.mode === "routed" && cloud?.target) {
        // Routy Cloud, mode auto: a cheaper model may serve the request if it passes the quality
        // guard; the named one is always the fallback. Its own checks (400s) come first.
        const named = cloud.target.model;
        fixedPrepared = deps.inference.prepareForModel(named, inferenceReq, tracker, cloud.target);
        plan = await router!.planRouted(routingInput!, routing, named, session);
        attemptModels = plan.models;
        tracker.metadata["routing"] = { decisionId: routing.decisionId, mode: routing.mode, strategy: routing.strategy };
        router!.attachIntelligent(tracker, routingInput!, routing, plan, () => chain, session, named);
        if (attemptModels[0]!.id !== named.id) fixedPrepared = deps.inference.prepareForModel(attemptModels[0]!, inferenceReq, tracker, cloud.targetFor(attemptModels[0]!));
      } else {
        // Phase 1 path: the requested model, as is, plus the client's own opt-in fallbacks.
        fixedPrepared = cloud?.target ? deps.inference.prepareForModel(cloud.target.model, inferenceReq, tracker, cloud.target) : deps.inference.prepare(inferenceReq, tracker);
        const hard = router?.config.policy.hardLimits;
        const fallbacks = routing?.fallbackModels
          ? deps.inference.resolveFallbackModels(routing.fallbackModels, fixedPrepared.model, inferenceReq, {
              modelIds: hard?.excludedModelIds ?? [],
              providerIds: hard?.excludedProviderIds ?? [],
            })
          : [];
        attemptModels = [fixedPrepared.model, ...fallbacks];
        if (fallbacks.length > 0) tracker.metadata["fallback"] = { models: fallbacks.map((m) => m.id), chain: [] };
        if (routing?.mode === "shadow") {
          tracker.metadata["routing"] = { decisionId: routing.decisionId, mode: routing.mode, strategy: routing.strategy };
          router!.attachShadow(tracker, routingInput!, routing, fixedPrepared.model.id, session, () => chain);
        } else {
          router?.attachFixed(tracker, () => chain);
        }
      }
    } catch (err) {
      const e = toRoutyError(err);
      tracker.fail(e);
      throw e;
    }

    // Automatic routing falls back by default; an explicit model only to the fallbacks the
    // client listed (already checked against the policy and the registry).
    const fallbackEnabled = (routing?.mode === "intelligent" && router!.config.fallback.enabled) || attemptModels.length > 1;
    const routedNamed = routing?.mode === "routed";
    const prepareAttempt = (model: ModelConfig, index: number): PreparedInference =>
      index === 0 && fixedPrepared ? fixedPrepared : deps.inference.prepareForModel(model, inferenceReq, tracker, cloud?.targetFor(model));
    const onFallback = (step: FallbackStep) => {
      const meta = tracker.metadata["routing"] as { cutOffModels?: string[] } | undefined;
      tracker.metadata["routing"] = {
        ...meta,
        fallbacks: chain.length,
        // Models whose reply was cut off and discarded (ids only): the session must not return to them.
        ...(step.errorCode === LENGTH_TRUNCATION_CODE ? { cutOffModels: [...(meta?.cutOffModels ?? []), step.fromModel] } : {}),
      };
      if (tracker.metadata["fallback"]) tracker.metadata["fallback"] = { ...(tracker.metadata["fallback"] as object), chain: [...chain] };
      request.log.warn({ fromModel: step.fromModel, toModel: step.toModel, errorCode: step.errorCode }, "routing fallback before response start");
    };

    const id = adapter.newId();
    const created = Math.floor(Date.now() / 1000);

    // Live quality check (#139): routed answers without tools, sampled. Submitted only after the
    // client has the whole answer, and run in the background.
    const qcCategory =
      deps.qualityChecker && routing?.mode === "intelligent" && plan?.decision && !tracker.requestHadTools && deps.qualityChecker.shouldSample(request.id)
        ? plan.decision.classification.primaryCategory
        : null;
    let qcText = "";
    const qcCollect = (ev: NormalizedStreamEvent) => {
      if (qcCategory !== null && ev.type === "content_delta" && ev.choiceIndex === 0 && qcText.length < QUALITY_CHECK_MAX_CHARS) qcText += ev.text;
    };
    const qcSubmit = (modelId: string, answer: string) => {
      if (qcCategory === null || answer.length >= QUALITY_CHECK_MAX_CHARS) return;
      deps.qualityChecker!.submit({ requestId: request.id, decisionId: routing?.decisionId ?? null, modelId, category: qcCategory, request: inferenceReq, answer });
    };

    // Non-streaming automatic routing: an unusable agent reply has not reached the client yet,
    // so it can be discarded in favour of the next ranked model (never changing max_tokens):
    // one cut off at the token limit, or one that wrote its tool call as text (R-54).
    // Not for an explicit model's opt-in fallback_models: those fall back on provider failures only.
    const fallbackCfg = router?.config.fallback;
    const replyFallback = routing !== null && routingExecutes(routing.mode) && fallbackEnabled && tracker.requestHadTools;
    const onCutOff = replyFallback && fallbackCfg!.onTruncation;
    const onTextToolCall = replyFallback && fallbackCfg!.onTextToolCall;
    const textToolCallRejection = (discardedInputTokens: number | null, discardedOutputTokens: number | null): ResultRejection => ({
      errorCode: TOOL_CALL_AS_TEXT_CODE,
      errorKind: "tool_call_as_text",
      discardedInputTokens,
      discardedOutputTokens,
    });
    const rejectCutOff = (r: { res: NormalizedResponse; snap?: AttemptSnapshot }): ResultRejection | null => {
      const { res } = r;
      const choice = res.choices[0];
      const toolCallCount = choice?.message.toolCalls?.length ?? 0;
      if (onTextToolCall && isToolCallAsText({ requestHadTools: tracker.requestHadTools, toolCallCount, content: contentText(choice?.message.content) })) {
        r.snap = tracker.takeAttempt();
        return textToolCallRejection(res.usage.inputTokens, res.usage.outputTokens);
      }
      const cutOff =
        onCutOff &&
        isCutOffReply({
          status: "success",
          finishReason: choice?.finishReason ?? null,
          toolCallCount,
          clientDisconnected: client.signal.aborted,
          requestHadTools: tracker.requestHadTools,
        });
      if (!cutOff) return null;
      // Discarded: measure the next attempt on its own, but keep this one's state in case
      // every later attempt fails and this reply is served after all.
      r.snap = tracker.takeAttempt();
      return { errorCode: LENGTH_TRUNCATION_CODE, errorKind: "length", discardedInputTokens: res.usage.inputTokens, discardedOutputTokens: res.usage.outputTokens };
    };

    // The last attempt that failed, and its own numbers (R-47): taken off the tracker so the
    // next attempt is timed from its own start, and restored if its error ends the request
    // (no later attempt ran), so the failure is reported with its model, status and timing.
    const lastFailure: { value: { err: unknown; snap: AttemptSnapshot } | null } = { value: null };
    const takeFailedAttempt = (err: unknown) => {
      lastFailure.value = { err, snap: tracker.takeAttempt() };
    };
    const restoreFailedAttempt = (err: unknown) => {
      const f = lastFailure.value;
      if (f && f.err === err) tracker.restoreAttempt(f.snap);
    };

    if (!tracker.streaming) {
      try {
        const { result } = await executeWithFallback(
          attemptModels,
          async (model, i) => {
            const p = prepareAttempt(model, i);
            try {
              const res = await deps.inference.complete(p, tracker, work);
              return { p, res } as { p: PreparedInference; res: NormalizedResponse; snap?: AttemptSnapshot };
            } catch (err) {
              takeFailedAttempt(err);
              throw err;
            }
          },
          {
            signal: work,
            enabled: fallbackEnabled,
            anyFailure: routedNamed,
            onFallback: (s) => (chain.push(s), onFallback(s)),
            ...(onCutOff || onTextToolCall ? { rejectResult: rejectCutOff } : {}),
          },
        );
        // A discarded reply served after all later attempts failed: report its own numbers.
        if (result.snap) tracker.restoreAttempt(result.snap);
        if (plan && routing) router!.noteFallbackForHeaders(session, routing, plan, chain, result.p.model.id);
        tracker.succeed(200);
        void reply.headers(routyHeaders(request.id, result.p, routing, session, admission));
        const body = adapter.respond(result.res, parsed, { id, created, model: result.p.model.id });
        qcSubmit(result.p.model.id, contentText(result.res.choices[0]?.message.content));
        return body;
      } catch (err) {
        restoreFailedAttempt(err);
        const e = asRoutyError(err);
        tracker.fail(e, { clientDisconnected: client.signal.aborted });
        throw e;
      }
    }

    // ---- Streaming -------------------------------------------------------------------
    let prepared: PreparedInference;
    let events: AsyncGenerator<NormalizedStreamEvent>;
    let buffered: NormalizedStreamEvent[];
    let upstreamDone: boolean;
    let pending: Promise<IteratorResult<NormalizedStreamEvent>> | undefined;
    // R-40: on an agent turn that can still fall back, reasoning is held until the first
    // content or tool-call delta (bounded per turn), so a stall or a reasoning-only cut-off
    // before that point falls back instead of reaching the client as a failed stream.
    const reasoningHoldMs = router?.config.fallback.reasoningHoldMs ?? 0;
    const holdReasoningFor = (i: number) => (fallbackEnabled && tracker.requestHadTools && reasoningHoldMs > 0 && i < attemptModels.length - 1 ? reasoningHoldMs : null);
    type StreamAttempt = HeldStream & { p: PreparedInference; ev: AsyncGenerator<NormalizedStreamEvent>; snap?: AttemptSnapshot };
    const rejectHeldCutOff = (r: StreamAttempt): ResultRejection | null => {
      // Only a reply that ended while nothing had been sent.
      if (!r.done) return null;
      const held = heldReplySummary(r.buffered);
      // Its content was held because it started with tool-call markup (R-54).
      if (onTextToolCall && isToolCallAsText({ requestHadTools: tracker.requestHadTools, toolCallCount: held.toolCalls, content: held.content })) {
        r.snap = tracker.takeAttempt();
        return textToolCallRejection(held.usage?.inputTokens ?? null, held.usage?.outputTokens ?? null);
      }
      // A cut-off: reasoning held, no content.
      if (!onCutOff || r.buffered.some((e) => e.type === "content_delta")) return null;
      const cutOff = isCutOffReply({
        status: "success",
        finishReason: held.finishReason,
        toolCallCount: held.toolCalls,
        clientDisconnected: client.signal.aborted,
        requestHadTools: tracker.requestHadTools,
      });
      if (!cutOff) return null;
      r.snap = tracker.takeAttempt();
      return { errorCode: LENGTH_TRUNCATION_CODE, errorKind: "length", discardedInputTokens: held.usage?.inputTokens ?? null, discardedOutputTokens: held.usage?.outputTokens ?? null };
    };
    try {
      // Commit to a 200 SSE response only once the upstream has produced its first data
      // event (on an agent turn that can fall back: its first content or tool call), not
      // as soon as it sends headers. Until then nothing has reached the client, so a
      // failure or a stall still gets a proper HTTP status and, in intelligent mode, can
      // fall back to another model.
      const { result } = await executeWithFallback<StreamAttempt>(
        attemptModels,
        async (model, i) => {
          const p = prepareAttempt(model, i);
          const holdReasoningMs = holdReasoningFor(i);
          const attempt = new AbortController();
          const ev = deps.inference.stream(p, tracker, holdReasoningMs === null ? work : AbortSignal.any([work, attempt.signal]));
          try {
            const held = await untilCommit(ev, deps.firstDataHoldMs ?? DEFAULT_FIRST_DATA_HOLD_MS, holdReasoningMs, onTextToolCall);
            if (held.reasoningTimedOut) {
              // Nothing was sent: abandon this reply and let the next model try.
              attempt.abort(new Error("reasoning hold exceeded"));
              throw new ProviderError({
                kind: "timeout",
                providerId: p.model.providerId,
                message: `The model reasoned for ${Math.round(holdReasoningMs! / 1000)} s without producing output or a tool call.`,
              });
            }
            return { p, ev, ...held };
          } catch (err) {
            // Its timing, first-token time (a held attempt may already have streamed
            // reasoning) and status must not be reported as the next attempt's.
            takeFailedAttempt(err);
            throw err;
          }
        },
        {
          signal: work,
          enabled: fallbackEnabled,
          anyFailure: routedNamed,
          onFallback: (s) => (chain.push(s), onFallback(s)),
          ...(onCutOff || onTextToolCall ? { rejectResult: rejectHeldCutOff } : {}),
        },
      );
      // A discarded cut-off served after all later attempts failed: report its own numbers.
      if (result.snap) tracker.restoreAttempt(result.snap);
      prepared = result.p;
      events = result.ev;
      buffered = result.buffered;
      upstreamDone = result.done;
      pending = result.pending;
      if (plan && routing) router!.noteFallbackForHeaders(session, routing, plan, chain, prepared.model.id);
    } catch (err) {
      restoreFailedAttempt(err);
      const e = asRoutyError(err);
      tracker.fail(e, { clientDisconnected: client.signal.aborted });
      throw e;
    }

    // From here on bytes go to the client: no fallback, no retry, no provider switch.
    reply.hijack();
    const sse = new SseWriter(reply.raw, {
      ...(deps.clientStallMs !== undefined ? { stallMs: deps.clientStallMs } : {}),
      ...(deps.shutdownSignal ? { signal: deps.shutdownSignal } : {}),
    });
    const encoder = adapter.stream(parsed, { id, created, model: prepared.model.id });
    sse.open(routyHeaders(request.id, prepared, routing, session, admission));
    // Bytes are going to the client: from here a failure can only be reported in-band.
    tracker.metadata["stream"] = { outputStarted: true };
    try {
      for (const frame of encoder.open()) await sse.sendFrame(frame);
      for (const ev of buffered) {
        qcCollect(ev);
        for (const frame of encoder.encode(ev)) await sse.sendFrame(frame);
      }
      if (pending) {
        // The first data event was late: the response opened without it.
        const r = await pending;
        if (r.done) upstreamDone = true;
        else {
          qcCollect(r.value);
          for (const frame of encoder.encode(r.value)) await sse.sendFrame(frame);
        }
      }
      if (!upstreamDone) {
        for await (const ev of events) {
          if (sse.isClosed) break;
          qcCollect(ev);
          for (const frame of encoder.encode(ev)) await sse.sendFrame(frame);
        }
      }
      if (sse.isClosed || client.signal.aborted) {
        // Client left; make sure the upstream is released.
        await events.return(undefined);
        tracker.fail(new ProviderError({ kind: "cancelled", providerId: prepared.model.providerId }), { clientDisconnected: true });
        return;
      }
      for (const frame of encoder.close()) await sse.sendFrame(frame);
      sse.end();
      tracker.succeed(200);
      qcSubmit(prepared.model.id, qcText);
    } catch (err) {
      const e = asRoutyError(err);
      const disconnected = client.signal.aborted || sse.isClosed;
      tracker.fail(e, { clientDisconnected: disconnected });
      if (disconnected) {
        request.log.info({ errorCode: e.code }, "stream ended: client disconnected");
      } else {
        // Headers are already sent: report the error in-band, then close.
        request.log.warn({ errorCode: e.code }, "stream failed after start");
        for (const frame of encoder.error(e, request.id)) await sse.sendFrame(frame);
        sse.end();
      }
    }
  });
}
