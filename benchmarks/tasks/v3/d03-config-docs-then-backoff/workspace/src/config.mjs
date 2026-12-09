export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? "0.0.0.0",
    logLevel: env.LOG_LEVEL ?? "info",
    maxBodyKb: Number(env.MAX_BODY_KB ?? 512),
    cacheDir: env.CACHE_DIR ?? ".cache",
    requestTimeoutMs: Number(env.REQUEST_TIMEOUT_MS ?? 30000),
  };
}
