import type { FastifyInstance } from "fastify";
import { extractFeatures } from "../../core/routing/features/feature-extractor.js";
import { parseRoutingConfig, type RoutingConfig } from "../../core/routing/routing.config.js";
import { anthropicMessagesAdapter } from "../adapters/anthropic-messages.adapter.js";
import {
  parseAnthropicCountTokensRequest,
  toAnthropicToolChoice,
  toAnthropicToolDefinitions,
  toNormalizedAnthropicMessages,
} from "../schemas/anthropic-messages.schema.js";
import { registerInferenceRoute, type InferenceRouteDeps } from "./inference-route.js";

/**
 * Anthropic Messages API: POST /v1/messages and POST /v1/messages/count_tokens.
 * Errors on these routes use the Anthropic envelope (see the error handler).
 */
export function registerAnthropicMessagesRoutes(app: FastifyInstance, deps: InferenceRouteDeps): void {
  registerInferenceRoute(app, "/v1/messages", deps, anthropicMessagesAdapter);

  const features: RoutingConfig["features"] = deps.routing?.config.features ?? parseRoutingConfig({}).features;
  /**
   * An estimate, not a tokenizer count: Routy's models use different tokenizers, so this is
   * the same characters-per-token heuristic routing uses (system, messages and tool schemas).
   */
  app.post("/v1/messages/count_tokens", async (request) => {
    const body = parseAnthropicCountTokensRequest(request.body);
    const tools = toAnthropicToolDefinitions(body);
    const toolChoice = toAnthropicToolChoice(body);
    const f = extractFeatures(
      {
        requestId: request.id,
        messages: toNormalizedAnthropicMessages(body),
        stream: false,
        constraints: {},
        ...(tools ? { tools } : {}),
        ...(toolChoice !== undefined ? { toolChoice } : {}),
      },
      features,
    );
    return { input_tokens: f.estimatedInputTokens.value };
  });
}
