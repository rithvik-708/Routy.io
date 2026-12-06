const LEVELS = ["debug", "info", "warn", "error"];

export function loadConfig(env = {}) {
  const port = env.PORT === undefined ? 8080 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer between 1 and 65535");
  const logLevel = env.LOG_LEVEL ?? "info";
  if (!LEVELS.includes(logLevel)) throw new Error("LOG_LEVEL must be one of " + LEVELS.join(", "));
  return { port, logLevel };
}
