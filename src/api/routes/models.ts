import type { FastifyInstance } from "fastify";
import type { ModelRegistry } from "../../core/models/model-registry.js";
import { modelNotFound } from "../../utils/errors.js";
import { toModelObject } from "../serializers/openai.js";

export function registerModelsRoutes(app: FastifyInstance, deps: { models: ModelRegistry; startedAt: number }): void {
  const created = Math.floor(deps.startedAt / 1000);

  // Only models the gateway can actually serve (enabled + provider configured).
  app.get("/v1/models", async () => ({
    object: "list",
    data: deps.models.listServable().map((m) => toModelObject(m, created)),
  }));

  app.get<{ Params: { "*": string } }>("/v1/models/*", async (request) => {
    // Wildcard so ids containing "/" (e.g. "nim/llama-3.3-70b") work.
    const id = request.params["*"];
    const m = deps.models.find(id);
    if (!m || !deps.models.isServable(m)) throw modelNotFound(id);
    return toModelObject(m, created);
  });
}
