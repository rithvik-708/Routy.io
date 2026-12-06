import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { modelsFileSchema, type ModelConfig } from "../core/models/model.types.js";
import { ConfigError } from "./env.js";

/** Load and validate the model registry file (config/models.json by default). */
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
