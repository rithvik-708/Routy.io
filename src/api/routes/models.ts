import type { FastifyInstance } from "fastify";
import type { ModelRegistry } from "../../core/models/model-registry.js";
import { modelNotFound } from "../../utils/errors.js";
import { toAutoModelObject, toModelObject } from "../serializers/openai.js";

export interface ModelsRouteDeps {
  models: ModelRegistry;
  startedAt: number;
  /** Public ids of the automatic-routing model (first is listed, the rest are aliases). Empty = routing off. */
  autoModelIds?: string[];
}

export function registerModelsRoutes(app: FastifyInstance, deps: ModelsRouteDeps): void {
  const created = Math.floor(deps.startedAt / 1000);
  const autoIds = deps.autoModelIds ?? [];

  const autoEntry = () => {
    const servable = deps.models.listServable();
    return autoIds.length > 0 && servable.length > 0 ? toAutoModelObject(autoIds, servable, created) : null;
  };

  // Only models the gateway can actually serve (enabled + provider configured), plus "auto".
  app.get("/v1/models", async () => {
    const auto = autoEntry();
    return {
      object: "list",
      data: [...deps.models.listServable().map((m) => toModelObject(m, created)), ...(auto ? [auto] : [])],
    };
  });

  app.get<{ Params: { "*": string } }>("/v1/models/*", async (request) => {
    // Wildcard so ids containing "/" (e.g. "routy/auto") work.
    const id = request.params["*"];
    if (autoIds.includes(id)) {
      const auto = autoEntry();
      if (!auto) throw modelNotFound(id);
      return auto;
    }
    const m = deps.models.find(id);
    if (!m || !deps.models.isServable(m)) throw modelNotFound(id);
    return toModelObject(m, created);
  });
}
