import type { FastifyInstance } from "fastify";
import { chatCompletionsAdapter } from "../adapters/chat-completions.adapter.js";
import { registerInferenceRoute, type InferenceRouteDeps } from "./inference-route.js";

export type ChatCompletionsRouteDeps = InferenceRouteDeps;

/** POST /v1/chat/completions (OpenAI Chat Completions). */
export function registerChatCompletionsRoute(app: FastifyInstance, deps: ChatCompletionsRouteDeps): void {
  registerInferenceRoute(app, "/v1/chat/completions", deps, chatCompletionsAdapter);
}
