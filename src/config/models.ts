import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { modelsFileSchema, type ModelConfig } from "../core/models/model.types.js";
import { ConfigError } from "./env.js";

/** Load and validate the model registry file (config/models.json by default). */
/**
 * How long a streaming response is held back for its first data event: twice the default
 * request timeout, or 10 s beyond the longest per-model first-byte limit if that is longer.
 * The hold must outlast every first-byte limit, or a slow first byte opens the response
 * before the limit fires and the request can no longer fall back.
 */
export function firstDataHoldMsFor(models: readonly ModelConfig[], requestTimeoutMs: number): number {
  const longestFirstByteMs = Math.max(0, ...models.map((m) => m.timeouts?.firstByteMs ?? 0));
  return Math.max(requestTimeoutMs * 2, longestFirstByteMs + 10_000);
}

export function loadModelsFile(path: string): ModelConfig[] {
  const abs = resolve(path);
  let raw: string;
  try {
    raw = readFileSync(abs, "utf8");
  } catch {
    throw new ConfigError(`Model configuration file not found: ${abs} (set MODELS_CONFIG_PATH)`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`Model configuration file ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = modelsFileSchema.safeParse(json);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(`Invalid model configuration in ${abs}:\n${lines.join("\n")}`);
  }
  return parsed.data.models;
}
