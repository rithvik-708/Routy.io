import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { InferenceTracker } from "../../core/inference/inference.tracker.js";
import type { InferenceService, PreparedInference } from "../../core/inference/inference.service.js";
import { SseWriter } from "../../core/streaming/sse.js";
import type { TelemetryService } from "../../observability/telemetry.service.js";
import { ProviderError, toErrorEnvelope, toRoutyError } from "../../utils/errors.js";
import { newCompletionId } from "../../utils/ids.js";
import {
  parseChatCompletionRequest,
  toModelParameters,
  toNormalizedMessages,
  toToolChoice,
  toToolDefinitions,
  type ChatCompletionRequest,
} from "../schemas/chat-completion.schema.js";
import { ChunkSerializer, toChatCompletion } from "../serializers/openai.js";
import { REQUEST_ID_HEADER } from "../middleware/request-id.js";

export interface ChatCompletionsRouteDeps {
  inference: InferenceService;
  telemetry: TelemetryService;
  logRequestContent: boolean;
}

/** Abort signal that fires if the client goes away before the response is finished. */
function clientDisconnectSignal(reply: FastifyReply): AbortController {
  const ac = new AbortController();
  reply.raw.on("close", () => {
    if (!reply.raw.writableFinished) ac.abort(new Error("client disconnected"));
  });
  return ac;
}

function routyHeaders(requestId: string, p: PreparedInference): Record<string, string> {
  return {
    [REQUEST_ID_HEADER]: requestId,
    "x-routy-model": p.model.id,
    "x-routy-provider": p.model.providerId,
  };
}

export function registerChatCompletionsRoute(app: FastifyInstance, deps: ChatCompletionsRouteDeps): void {
  app.post("/v1/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    const tracker = new InferenceTracker(request.id, deps.telemetry);
    const client = clientDisconnectSignal(reply);
    const rawModel = (request.body as { model?: unknown } | null)?.model;
    tracker.requestedModel = typeof rawModel === "string" ? rawModel.slice(0, 256) : "";

    let prepared: PreparedInference;
    let body: ChatCompletionRequest;
    try {
      body = parseChatCompletionRequest(request.body);
      tracker.streaming = body.stream === true;
      if (deps.logRequestContent) {
        // Debug-only content logging; disabled by default (LOG_REQUEST_CONTENT).
        request.log.debug({ messages: body.messages, tools: body.tools?.map((t) => t.function.name) }, "request content");
      }
      prepared = deps.inference.prepare(
        {
          model: body.model,
          messages: toNormalizedMessages(body),
          params: toModelParameters(body),
          ...(body.tools ? { tools: toToolDefinitions(body) } : {}),
          ...(body.tool_choice !== undefined ? { toolChoice: toToolChoice(body) } : {}),
          ...(body.user !== undefined ? { user: body.user } : {}),
          stream: body.stream === true,
        },
        tracker,
      );
    } catch (err) {
      const e = toRoutyError(err);
      tracker.fail(e);
      throw e;
    }

    const id = newCompletionId();
    const created = Math.floor(Date.now() / 1000);

    if (!tracker.streaming) {
      try {
        const res = await deps.inference.complete(prepared, tracker, client.signal);
        tracker.succeed(200);
        void reply.headers(routyHeaders(request.id, prepared));
        return toChatCompletion(res, { id, created, model: prepared.model.id });
      } catch (err) {
        const e = toRoutyError(err);
        tracker.fail(e, { clientDisconnected: client.signal.aborted });
        throw e;
      }
    }

    // ---- Streaming -------------------------------------------------------------------
    const events = deps.inference.stream(prepared, tracker, client.signal);
    let first: IteratorResult<unknown>;
    try {
      // Wait for the upstream to accept the request before committing to a 200 SSE
      // response, so pre-stream failures still get a proper HTTP status.
      first = await events.next();
    } catch (err) {
      const e = toRoutyError(err);
      tracker.fail(e, { clientDisconnected: client.signal.aborted });
      throw e;
    }

    reply.hijack();
    const sse = new SseWriter(reply.raw);
    const serializer = new ChunkSerializer({
      id,
      created,
      model: prepared.model.id,
      includeUsage: body.stream_options?.include_usage === true,
    });
    sse.open(routyHeaders(request.id, prepared));
    try {
      if (!first.done) {
        for (const chunk of serializer.serialize(first.value as Parameters<ChunkSerializer["serialize"]>[0])) {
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
