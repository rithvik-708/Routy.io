const LEVELS = ["debug", "info", "warn", "error"];

export function loadConfig(env = {}) {
  const port = env.PORT === undefined ? 8080 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer between 1 and 65535");
  const logLevel = env.LOG_LEVEL ?? "info";
  if (!LEVELS.includes(logLevel)) throw new Error("LOG_LEVEL must be one of " + LEVELS.join(", "));
  const cacheTtlSeconds = env.CACHE_TTL_SECONDS === undefined ? 300 : Number(env.CACHE_TTL_SECONDS);
  if (env.CACHE_TTL_SECONDS === "" || !Number.isInteger(cacheTtlSeconds) || cacheTtlSeconds < 1) throw new Error("CACHE_TTL_SECONDS must be a positive integer");
  return { port, logLevel, cacheTtlSeconds };
}
