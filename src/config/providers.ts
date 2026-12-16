import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { ConfigError } from "./env.js";

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const limit = z.number().int().min(0);

/**
 * One upstream in PROVIDERS_CONFIG_PATH. `apiKeyEnv` is the NAME of the environment variable
 * that holds the key: keys never appear in this file (an `apiKey` field is rejected).
 */
export const providerEntrySchema = z
  .object({
    id: z.string().regex(PROVIDER_ID, "id must be 1-64 chars of a-z 0-9 . _ - (models refer to it as providerId)"),
    kind: z.literal("openai-compatible").default("openai-compatible"),
    baseUrl: z.url().transform((u) => u.replace(/\/+$/, "")),
    apiKeyEnv: z.string().regex(ENV_VAR_NAME, "apiKeyEnv must be an environment variable NAME such as DEEPINFRA_API_KEY, not the key"),
    maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).default("max_tokens"),
    supportsStreamUsage: z.boolean().default(true),
    rateLimitScope: z.enum(["key", "model"]).default("key"),
    limits: z
      .object({ requestsPerMinute: limit.default(0), maxConcurrent: limit.default(0) })
      .strict()
      .optional(),
  })
  .strict();

export const providersFileSchema = z
  .object({ providers: z.array(providerEntrySchema) })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.providers.forEach((p, i) => {
      if (seen.has(p.id)) ctx.addIssue({ code: "custom", path: ["providers", i, "id"], message: `duplicate provider id '${p.id}'` });
      seen.add(p.id);
    });
  });

export type ProviderEntry = z.infer<typeof providerEntrySchema>;

/** Load and validate PROVIDERS_CONFIG_PATH. Error messages never contain key values. */
export function loadProvidersFile(path: string): ProviderEntry[] {
  const abs = resolve(path);
  let raw: string;
  try {
    raw = readFileSync(abs, "utf8");
  } catch {
    throw new ConfigError(`Providers configuration file not found: ${abs} (PROVIDERS_CONFIG_PATH)`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`Providers configuration file ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = providersFileSchema.safeParse(json);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(`Invalid providers configuration in ${abs}:\n${lines.join("\n")}`);
  }
  return parsed.data.providers;
}
