import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { ConfigError } from "./env.js";

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const limit = z.number().int().min(0);
/** Routy's own secrets: never sent upstream as a provider key, even by a typo. */
const RESERVED_ENV = new Set(["ROUTY_API_KEY", "ROUTY_ADMIN_API_KEY", "DATABASE_URL", "TEST_DATABASE_URL"]);

/**
 * One upstream in PROVIDERS_CONFIG_PATH. `apiKeyEnv` is the NAME of the environment variable
 * that holds the key: keys never appear in this file (an `apiKey` field is rejected).
 */
export const providerEntrySchema = z
  .object({
    id: z.string().regex(PROVIDER_ID, "id must be 1-64 chars of a-z 0-9 . _ - (models refer to it as providerId)"),
    /** "anthropic": the native Messages API (baseUrl e.g. https://api.anthropic.com/v1); maxTokensField and supportsStreamUsage do not apply. */
    kind: z.enum(["openai-compatible", "anthropic"]).default("openai-compatible"),
    baseUrl: z.url().transform((u) => u.replace(/\/+$/, "")),
    apiKeyEnv: z
      .string()
      .regex(ENV_VAR_NAME, "apiKeyEnv must be an environment variable NAME such as DEEPINFRA_API_KEY, not the key")
      .refine((n) => !RESERVED_ENV.has(n), "apiKeyEnv cannot name one of Routy's own secrets"),
    maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).default("max_tokens"),
    supportsStreamUsage: z.boolean().default(true),
    /** Default: "model" for id nvidia-nim (NIM's hosted catalogue limits per model), else "key". */
    rateLimitScope: z.enum(["key", "model"]).optional(),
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
  } catch {
    // The parser's message quotes part of the file; a key pasted into it by mistake must not reach the logs.
    throw new ConfigError(`Providers configuration file ${abs} is not valid JSON`);
  }
  const parsed = providersFileSchema.safeParse(json);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(`Invalid providers configuration in ${abs}:\n${lines.join("\n")}`);
  }
  return parsed.data.providers;
}
