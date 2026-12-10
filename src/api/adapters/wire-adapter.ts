import type { InferenceRequest } from "../../core/inference/inference.service.js";
import type { NormalizedResponse, NormalizedStreamEvent } from "../../core/inference/inference.types.js";
import type { SseFrame } from "../../core/streaming/sse.js";
import type { RoutyError } from "../../utils/errors.js";
import type { RoutingControls } from "../schemas/chat-completion.schema.js";

/** The wire format a request arrived in: recorded in telemetry. */
export const API_FORMATS = ["chat_completions", "responses", "messages"] as const;
export type ApiFormat = (typeof API_FORMATS)[number];

/** A request parsed from one wire format into Routy's normalized form. */
export interface ParsedWireRequest {
  /** Public model id as sent (or "auto"). */
  model: string;
  stream: boolean;
  inference: InferenceRequest;
  /** Routy routing controls (`routing` in the body), never forwarded upstream. */
  routing?: RoutingControls | undefined;
  /** Debug-only content logging (LOG_REQUEST_CONTENT). */
  logContent(): Record<string, unknown>;
}

export interface WireContext {
  /** Routy's id for the response (format-specific prefix). */
  id: string;
  /** Unix seconds. */
  created: number;
  /** Public id of the model that served the request. */
  model: string;
}

/** Turns normalized stream events into SSE frames of one wire format. Stateful, one per response. */
export interface WireStreamEncoder {
  /** Frames sent as soon as the response opens. */
  open(): SseFrame[];
  encode(ev: NormalizedStreamEvent): SseFrame[];
  /** Frames that end a stream that succeeded. */
  close(): SseFrame[];
  /** Frames that report a failure after the stream started (in-band), then the stream ends. */
  error(err: RoutyError, requestId: string): SseFrame[];
}

/**
 * One public inference API (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages)
 * mapped onto the normalized core: routing, sessions, fallback, cut-off handling and
 * telemetry are shared, only parsing and serialization differ.
 */
export interface WireAdapter<P extends ParsedWireRequest = ParsedWireRequest> {
  readonly format: ApiFormat;
  /** Validates and maps a raw body. Throws RoutyError (400) for anything it cannot honour. */
  parse(body: unknown): P;
  newId(): string;
  respond(res: NormalizedResponse, parsed: P, ctx: WireContext): object;
  stream(parsed: P, ctx: WireContext): WireStreamEncoder;
}
