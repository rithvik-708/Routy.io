import { modelDisabled, modelNotFound, modelUnavailable } from "../../utils/errors.js";
import { modelConfigSchema, type ModelConfig, type ModelConfigInput } from "./model.types.js";

export interface ResolvedModel {
  /** The id the client sent (may be an alias). */
  requested: string;
  config: ModelConfig;
}

/**
 * Registry of public Routy model ids. Public ids and aliases are independent of
 * upstream provider model ids. A model is "servable" when it is enabled and its
 * provider is registered (has credentials).
 */
export class ModelRegistry {
  private readonly byId = new Map<string, ModelConfig>();
  private readonly aliasToId = new Map<string, string>();

  constructor(
    models: ModelConfigInput[],
    private readonly isProviderAvailable: (providerId: string) => boolean,
  ) {
    for (const input of models) {
      const m = modelConfigSchema.parse(input);
      if (this.byId.has(m.id) || this.aliasToId.has(m.id)) {
        throw new Error(`Duplicate model id or alias '${m.id}' in model configuration`);
      }
      this.byId.set(m.id, m);
    }
    for (const m of this.byId.values()) {
      for (const alias of m.aliases) {
        if (this.byId.has(alias) || this.aliasToId.has(alias)) {
          throw new Error(`Alias '${alias}' of model '${m.id}' collides with another model id or alias`);
        }
        this.aliasToId.set(alias, m.id);
      }
    }
  }

  /** Look up by id or alias without availability checks. */
  find(idOrAlias: string): ModelConfig | undefined {
    return this.byId.get(idOrAlias) ?? this.byId.get(this.aliasToId.get(idOrAlias) ?? "");
  }

  /**
   * Resolve a requested model to a servable configuration.
   * @throws RoutyError model_not_found | model_disabled | model_unavailable
   */
  resolve(requested: string): ResolvedModel {
    const config = this.find(requested);
    if (!config) throw modelNotFound(requested);
    if (!config.enabled) throw modelDisabled(requested);
    if (!this.isProviderAvailable(config.providerId)) throw modelUnavailable(requested);
    return { requested, config };
  }

  isServable(m: ModelConfig): boolean {
    return m.enabled && this.isProviderAvailable(m.providerId);
  }

  /** Models the gateway can actually serve right now. */
  listServable(): ModelConfig[] {
    return [...this.byId.values()].filter((m) => this.isServable(m));
  }

  listAll(): ModelConfig[] {
    return [...this.byId.values()];
  }
}
