import type { FastifyInstance } from "fastify";
import { RoutyError } from "../../utils/errors.js";
import { responsesAdapter } from "../adapters/responses.adapter.js";
import { registerInferenceRoute, type InferenceRouteDeps } from "./inference-route.js";

const notStored = (id: string) =>
  new RoutyError({
    status: 404,
    type: "invalid_request_error",
    code: "response_not_found",
    param: "response_id",
    message: `Response '${id}' not found: Routy does not store responses (store is not supported).`,
  });

/**
 * OpenAI Responses API: POST /v1/responses. Responses are not stored, so retrieving or deleting
 * one by id is answered with 404 response_not_found.
 */
export function registerResponsesRoutes(app: FastifyInstance, deps: InferenceRouteDeps): void {
  registerInferenceRoute(app, "/v1/responses", deps, responsesAdapter);
  app.get<{ Params: { id: string } }>("/v1/responses/:id", async (request) => {
    throw notStored(request.params.id);
  });
  app.delete<{ Params: { id: string } }>("/v1/responses/:id", async (request) => {
    throw notStored(request.params.id);
  });
}
