import { z } from "zod";

/** SHUTDOWN_TIMEOUT_MS must leave at least this much after the drain for flushing and closing. */
const MIN_SHUTDOWN_FLUSH_MS = 3_000;

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const optionalUrl = (fallback: string) =>
  z.preprocess(emptyToUndefined, z.url().default(fallback)).transform((u) => u.replace(/\/+$/, ""));

const booleanFlag = (fallback: boolean) =>
  z.preprocess((v) => {
    if (v === undefined || v === "") return fallback;
    if (typeof v === "boolean") return v;
    const s = String(v).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(s)) return true;
    if (["0", "false", "no", "off"].includes(s)) return false;
    return v;
  }, z.boolean());

const intWithDefault = (fallback: number, min: number, max: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).max(max).default(fallback));

/** Postgres schema name for DATABASE_SCHEMA: a plain lowercase identifier (it goes into search_path). */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** The schema the gateway owns in cloud mode (contract C4.1). */
export const CLOUD_DATABASE_SCHEMA = "telemetry";

const baseShape = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    HOST: z.preprocess(emptyToUndefined, z.string().default("127.0.0.1")),
    PORT: intWithDefault(4000, 1, 65535),

    /**
     * selfhosted (default): one operator, one static key, providers from env. cloud: multi-tenant
     * Routy Cloud; tenants, keys and provider credentials come from the control schema.
     */
    ROUTY_MODE: z.preprocess(emptyToUndefined, z.enum(["selfhosted", "cloud"]).default("selfhosted")),

    /** Required in selfhosted mode (checked below); ignored in cloud mode. */
    ROUTY_API_KEY: optionalString,

    TELEMETRY_SINK: z.enum(["postgres", "log"]).default("postgres"),
    DATABASE_URL: optionalString,
    /**
     * Postgres schema set as search_path on every connection (migrations included). Unset in
     * selfhosted mode = the server's default (public). Required, and must be "telemetry", in cloud mode.
     */
    DATABASE_SCHEMA: z.preprocess(emptyToUndefined, z.string().regex(SCHEMA_NAME, "DATABASE_SCHEMA must be a lowercase Postgres identifier").optional()),
    /** Request-path pool (session lookups and saves, telemetry writes). */
    DATABASE_POOL_MAX: intWithDefault(10, 1, 200),
    /** Server-side statement_timeout on the request-path pool (0 = none). */
    DATABASE_STATEMENT_TIMEOUT_MS: intWithDefault(15_000, 0, 600_000),
    /** Separate small pool for the routing stats refresh and the analytics endpoints, so they cannot starve request-path lookups. */
    DATABASE_ANALYTICS_POOL_MAX: intWithDefault(2, 1, 50),
    DATABASE_ANALYTICS_STATEMENT_TIMEOUT_MS: intWithDefault(30_000, 0, 600_000),
    /** Telemetry writes held in memory at most when the database is slow; beyond it records are dropped (and counted). */
    TELEMETRY_MAX_PENDING: intWithDefault(5_000, 100, 1_000_000),
    /** Telemetry rows (inference_requests, routing_decisions) older than this are deleted hourly. 0 = keep forever. */
    TELEMETRY_RETENTION_DAYS: intWithDefault(30, 0, 3_650),

    NVIDIA_NIM_API_KEY: optionalString,
    NVIDIA_NIM_BASE_URL: optionalUrl("https://integrate.api.nvidia.com/v1"),

    OPENAI_API_KEY: optionalString,
    OPENAI_BASE_URL: optionalUrl("https://api.openai.com/v1"),
    // api.openai.com accepts max_completion_tokens (required by reasoning models);
    // many other OpenAI-compatible servers only understand max_tokens.
    OPENAI_MAX_TOKENS_FIELD: z.enum(["max_tokens", "max_completion_tokens"]).default("max_completion_tokens"),

    /**
     * Optional JSON list of upstream providers (several OpenAI-compatible URLs, each with its own
     * key env var). Unset: only the NVIDIA_NIM_* and OPENAI_* variables below are used.
     */
    PROVIDERS_CONFIG_PATH: optionalString,

    /** List prices (config/price-sheet.json) that models.json entries can reference with priceRef. */
    PRICE_SHEET_PATH: z.preprocess(emptyToUndefined, z.string().default("config/price-sheet.json")),

    MODELS_CONFIG_PATH: z.preprocess(emptyToUndefined, z.string().default("config/models.json")),

    // ---- Phase 2: routing ----
    /** Default: config/routing.production.json when NODE_ENV=production (no client overrides), else config/routing.json. */
    ROUTING_CONFIG_PATH: optionalString,
    QUALITY_SCORES_PATH: z.preprocess(emptyToUndefined, z.string().default("config/quality-scores.json")),
    /** replay.json from `pnpm audit:replay`: seeds live quality checks (routing.quality.live) at startup. */
    QUALITY_SEED_REPLAY_PATH: z.preprocess(emptyToUndefined, z.string().optional()),
    /**
     * Separate key for /v1/routing/explain and /v1/analytics/*. Outside production it falls back to
     * ROUTY_API_KEY; in production it is required and must differ, so the key embedded in client
     * code can never read analytics.
     */
    ROUTY_ADMIN_API_KEY: optionalString,
    /** Research predictor service (routy.predictor.v1). Unset = research routing disabled. */
    RESEARCH_PREDICTOR_URL: z.preprocess(emptyToUndefined, z.url().optional()),
    RESEARCH_PREDICTOR_TIMEOUT_MS: intWithDefault(200, 10, 10_000),
    RESEARCH_PREDICTOR_SEND_TEXT: booleanFlag(false),

    // Limits toward each provider (one API key carries all of its models' traffic). A request
    // over the limit waits in a queue for up to PROVIDER_QUEUE_TIMEOUT_MS, then gets a 429 with
    // Retry-After. 0 = unlimited. NIM defaults follow the hosted free tier (40 requests/min).
    NVIDIA_NIM_MAX_RPM: intWithDefault(40, 0, 100_000),
    /**
     * What an upstream 429 limits: "model" (one model; routing may fall back to another model
     * of the same provider) or "key" (every model of the provider). NIM's hosted catalogue
     * limits per model; OpenAI's default here is the conservative "key".
     */
    NVIDIA_NIM_RATE_LIMIT_SCOPE: z.enum(["key", "model"]).default("model"),
    OPENAI_RATE_LIMIT_SCOPE: z.enum(["key", "model"]).default("key"),
    NVIDIA_NIM_MAX_CONCURRENT: intWithDefault(8, 0, 10_000),
    OPENAI_MAX_RPM: intWithDefault(0, 0, 100_000),
    OPENAI_MAX_CONCURRENT: intWithDefault(0, 0, 10_000),
    PROVIDER_QUEUE_TIMEOUT_MS: intWithDefault(20_000, 0, 600_000),

    REQUEST_TIMEOUT_MS: intWithDefault(60_000, 1_000, 900_000),
    MAX_RETRIES: intWithDefault(0, 0, 3),
    RETRY_BASE_DELAY_MS: intWithDefault(250, 0, 10_000),

    /** On SIGTERM/SIGINT: in-flight requests get SHUTDOWN_DRAIN_MS to finish, then are ended with an error; the process exits by SHUTDOWN_TIMEOUT_MS. */
    SHUTDOWN_DRAIN_MS: intWithDefault(15_000, 0, 600_000),
    SHUTDOWN_TIMEOUT_MS: intWithDefault(25_000, 1_000, 600_000),

    /**
     * Daily ceiling on estimated spend (USD at list prices, UTC day). Over it, requests get 429
     * until midnight UTC. Unset = no cap. Only priced models count toward it.
     */
    ROUTY_DAILY_SPEND_CAP_USD: z.preprocess(emptyToUndefined, z.coerce.number().positive().optional()),
    /**
     * Kill switch: every request runs in fixed mode on the model it names (no routing, no
     * shadow, no fallback, no sessions); "auto" requests go to routing.safeDefaultModel.
     */
    ROUTY_PASSTHROUGH: booleanFlag(false),

    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    LOG_PRETTY: booleanFlag(false),
    LOG_REQUEST_CONTENT: booleanFlag(false),

    // ---- Cloud mode (ROUTY_MODE=cloud); ignored in selfhosted mode ----
    /** Bearer token the dashboard sends to /internal/v1/* (contract C12). At least 32 characters. */
    ROUTY_INTERNAL_TOKEN: optionalString,
    /** The dashboard's public origin (APP_ORIGIN), used in error messages. Never hard-code a domain. */
    ROUTY_DASHBOARD_URL: z.preprocess(emptyToUndefined, z.url().optional()).transform((u) => u?.replace(/\/+$/, "")),
    /** Lets custom provider base URLs reach private addresses and plain http (local development and tests only). */
    ROUTY_ALLOW_PRIVATE_UPSTREAMS: booleanFlag(false),
    CLOUD_AUTH_CACHE_TTL_MS: intWithDefault(60_000, 0, 3_600_000),
    CLOUD_AUTH_NEGATIVE_TTL_MS: intWithDefault(10_000, 0, 3_600_000),
    CLOUD_CONFIG_CACHE_TTL_MS: intWithDefault(30_000, 0, 3_600_000),
    CLOUD_USAGE_FLUSH_MS: intWithDefault(5_000, 100, 600_000),
    CLOUD_AUTH_CACHE_MAX: intWithDefault(50_000, 1, 10_000_000),
    CLOUD_PROVIDER_CACHE_MAX: intWithDefault(5_000, 1, 1_000_000),
  });

type BaseEnv = z.infer<typeof baseShape>;

export const envSchema = baseShape.superRefine((env, ctx) => {
  if (env.ROUTY_ALLOW_PRIVATE_UPSTREAMS && env.NODE_ENV === "production") {
    ctx.addIssue({
      code: "custom",
      path: ["ROUTY_ALLOW_PRIVATE_UPSTREAMS"],
      message: "ROUTY_ALLOW_PRIVATE_UPSTREAMS=true is for local development and tests only; it is refused when NODE_ENV=production",
    });
  }
  if (env.ROUTY_MODE === "cloud") cloudChecks(env, ctx);
  else selfhostedChecks(env, ctx);
  if (env.SHUTDOWN_DRAIN_MS + MIN_SHUTDOWN_FLUSH_MS > env.SHUTDOWN_TIMEOUT_MS) {
    ctx.addIssue({ code: "custom", path: ["SHUTDOWN_DRAIN_MS"], message: `SHUTDOWN_TIMEOUT_MS must be at least SHUTDOWN_DRAIN_MS + ${MIN_SHUTDOWN_FLUSH_MS} ms (time to end in-flight requests, flush telemetry and close the pools before the process exits)` });
  }
  if (env.TELEMETRY_SINK === "postgres" && !env.DATABASE_URL) {
    ctx.addIssue({
      code: "custom",
      path: ["DATABASE_URL"],
      message: "DATABASE_URL is required when TELEMETRY_SINK=postgres (set TELEMETRY_SINK=log to run without a database)",
    });
  }
});

/** Today's single-tenant rules: one static client key (and, in production, a separate admin key). */
function selfhostedChecks(env: BaseEnv, ctx: z.RefinementCtx): void {
  if (!env.ROUTY_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["ROUTY_API_KEY"], message: "ROUTY_API_KEY is required (the key clients send as 'Authorization: Bearer <key>')" });
  } else if (env.ROUTY_API_KEY.length < 16) {
    ctx.addIssue({ code: "custom", path: ["ROUTY_API_KEY"], message: "ROUTY_API_KEY must be at least 16 characters" });
  }
  if (env.ROUTY_ADMIN_API_KEY !== undefined && env.ROUTY_ADMIN_API_KEY.length < 16) {
    ctx.addIssue({ code: "custom", path: ["ROUTY_ADMIN_API_KEY"], message: "ROUTY_ADMIN_API_KEY must be at least 16 characters" });
  }
  if (env.NODE_ENV === "production") {
    if (!env.ROUTY_ADMIN_API_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["ROUTY_ADMIN_API_KEY"],
        message: "ROUTY_ADMIN_API_KEY is required when NODE_ENV=production (a separate key for analytics and routing explain, so the client key cannot read them)",
      });
    } else if (env.ROUTY_ADMIN_API_KEY === env.ROUTY_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["ROUTY_ADMIN_API_KEY"], message: "ROUTY_ADMIN_API_KEY must differ from ROUTY_API_KEY when NODE_ENV=production" });
    }
  }
}

/** Routy Cloud rules (gateway spec 2.1, contract C15). Messages name variables, never values. */
function cloudChecks(env: BaseEnv, ctx: z.RefinementCtx): void {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (env.TELEMETRY_SINK !== "postgres") issue("TELEMETRY_SINK", "TELEMETRY_SINK must be postgres when ROUTY_MODE=cloud");
  if (env.DATABASE_SCHEMA !== CLOUD_DATABASE_SCHEMA) {
    issue("DATABASE_SCHEMA", `DATABASE_SCHEMA must be "${CLOUD_DATABASE_SCHEMA}" when ROUTY_MODE=cloud (the schema the gateway owns, contract C4.1)`);
  }
  if (!env.ROUTY_INTERNAL_TOKEN) {
    issue("ROUTY_INTERNAL_TOKEN", "ROUTY_INTERNAL_TOKEN is required when ROUTY_MODE=cloud (generate with `openssl rand -hex 32`)");
  } else if (env.ROUTY_INTERNAL_TOKEN.length < 32) {
    issue("ROUTY_INTERNAL_TOKEN", "ROUTY_INTERNAL_TOKEN must be at least 32 characters");
  }
  if (!env.ROUTY_DASHBOARD_URL) issue("ROUTY_DASHBOARD_URL", "ROUTY_DASHBOARD_URL is required when ROUTY_MODE=cloud (the dashboard's origin, used in error messages)");
  if (env.LOG_REQUEST_CONTENT) issue("LOG_REQUEST_CONTENT", "LOG_REQUEST_CONTENT=true is refused when ROUTY_MODE=cloud (no prompt or completion may reach a log)");
  if (env.RESEARCH_PREDICTOR_SEND_TEXT) {
    issue("RESEARCH_PREDICTOR_SEND_TEXT", "RESEARCH_PREDICTOR_SEND_TEXT=true is refused when ROUTY_MODE=cloud (no prompt text may leave the gateway except to the tenant's provider)");
  }
}

export type Env = z.infer<typeof envSchema>;

export const DEFAULT_ROUTING_CONFIG_PATH = "config/routing.json";
export const PRODUCTION_ROUTING_CONFIG_PATH = "config/routing.production.json";
export const CLOUD_ROUTING_CONFIG_PATH = "config/routing.cloud.json";

/**
 * Defaults that differ in cloud mode, applied only to variables the operator left unset
 * (contract C4.1 connection budget: 5 request-path + 1 analytics connections per instance;
 * Cloud Run sends SIGKILL 10 s after SIGTERM).
 */
const CLOUD_DEFAULTS: Readonly<Record<string, string>> = {
  DATABASE_POOL_MAX: "5",
  DATABASE_ANALYTICS_POOL_MAX: "1",
  ROUTING_CONFIG_PATH: CLOUD_ROUTING_CONFIG_PATH,
  SHUTDOWN_DRAIN_MS: "6000",
  SHUTDOWN_TIMEOUT_MS: "9500",
};

/** Set in the environment but ignored in cloud mode (one info line each group at startup). */
const CLOUD_IGNORED_AUTH = ["ROUTY_API_KEY", "ROUTY_ADMIN_API_KEY"] as const;
const CLOUD_IGNORED_PROVIDERS = ["OPENAI_API_KEY", "NVIDIA_NIM_API_KEY", "PROVIDERS_CONFIG_PATH", "MODELS_CONFIG_PATH"] as const;

const CREDENTIALS_KEY_VAR = /^ROUTY_CREDENTIALS_KEY_V([1-9][0-9]{0,3})$/;
const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The master keys that decrypt tenants' provider credentials (contract C6), by version.
 * Never serialised or printed: JSON and util.inspect show only the versions.
 */
export class CredentialKeyRing {
  readonly #keys: ReadonlyMap<number, Buffer>;
  constructor(keys: ReadonlyMap<number, Buffer>) {
    this.#keys = keys;
  }
  get(version: number): Buffer | undefined {
    return this.#keys.get(version);
  }
  versions(): number[] {
    return [...this.#keys.keys()].sort((a, b) => a - b);
  }
  get size(): number {
    return this.#keys.size;
  }
  toJSON() {
    return { versions: this.versions() };
  }
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return `CredentialKeyRing(versions: ${this.versions().join(", ") || "none"})`;
  }
}

/** Reads every ROUTY_CREDENTIALS_KEY_V{n}; each must be the base64 of exactly 32 bytes. */
export function parseCredentialKeys(source: Record<string, string | undefined>): { ring: CredentialKeyRing; issues: string[] } {
  const keys = new Map<number, Buffer>();
  const issues: string[] = [];
  for (const [name, raw] of Object.entries(source)) {
    const match = CREDENTIALS_KEY_VAR.exec(name);
    const value = raw?.trim();
    if (!match || !value) continue;
    const bytes = STRICT_BASE64.test(value) && value.length % 4 === 0 ? Buffer.from(value, "base64") : null;
    if (!bytes || bytes.length !== 32) {
      issues.push(`  - ${name}: must be the base64 of exactly 32 bytes (generate with \`openssl rand -base64 32\`)`);
      continue;
    }
    keys.set(Number(match[1]), bytes);
  }
  return { ring: new CredentialKeyRing(keys), issues };
}

export type LoadedEnv = Env & {
  ROUTING_CONFIG_PATH: string;
  /** Provider-credential master keys (cloud mode; empty in selfhosted mode). */
  credentialKeys: CredentialKeyRing;
  /** Names of variables that are set but ignored because ROUTY_MODE=cloud (for one info log line each group). */
  ignoredInCloud: { auth: string[]; providers: string[] };
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const isSet = (v: string | undefined) => v !== undefined && v.trim() !== "";

/** Parse and validate configuration. Throws ConfigError with a readable, secret-free message. */
export function loadEnv(source: Record<string, string | undefined> = process.env): LoadedEnv {
  const cloud = source["ROUTY_MODE"]?.trim() === "cloud";
  const input = { ...source };
  if (cloud) {
    for (const [name, value] of Object.entries(CLOUD_DEFAULTS)) if (!isSet(input[name])) input[name] = value;
  }
  const result = envSchema.safeParse(input);
  const lines = result.success ? [] : result.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`);
  const { ring, issues: keyIssues } = cloud ? parseCredentialKeys(source) : { ring: new CredentialKeyRing(new Map()), issues: [] };
  lines.push(...keyIssues);
  if (cloud && keyIssues.length === 0 && ring.size === 0) {
    lines.push("  - ROUTY_CREDENTIALS_KEY_V1: at least one ROUTY_CREDENTIALS_KEY_V{n} is required when ROUTY_MODE=cloud (the base64 of 32 random bytes: `openssl rand -base64 32`)");
  }
  if (!result.success || lines.length > 0) {
    throw new ConfigError(`Invalid Routy configuration:\n${lines.join("\n")}\nSee .env.example for all options.`);
  }
  const env = result.data;
  // Production defaults to the locked-down routing policy unless the operator names a file.
  env.ROUTING_CONFIG_PATH ??= env.NODE_ENV === "production" ? PRODUCTION_ROUTING_CONFIG_PATH : DEFAULT_ROUTING_CONFIG_PATH;
  const ignoredInCloud = {
    auth: cloud ? CLOUD_IGNORED_AUTH.filter((n) => isSet(source[n])) : [],
    providers: cloud ? CLOUD_IGNORED_PROVIDERS.filter((n) => isSet(source[n])) : [],
  };
  return Object.assign(env, { ROUTING_CONFIG_PATH: env.ROUTING_CONFIG_PATH, credentialKeys: ring, ignoredInCloud });
}
