import { pino, type Logger, type LoggerOptions } from "pino";

export type { Logger };

/**
 * Paths that must never be logged. Raw credentials are never put in log objects by
 * Routy itself; this is defence in depth against accidental inclusion.
 */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers['x-api-key']",
  "headers.authorization",
  "authorization",
  "apiKey",
  "*.apiKey",
  "*.api_key",
];

export interface LoggerConfig {
  level: string;
  pretty: boolean;
}

export function createLoggerOptions(cfg: LoggerConfig): LoggerOptions {
  return {
    level: cfg.level,
    base: { service: "routy" },
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    timestamp: pino.stdTimeFunctions.isoTime,
    ...(cfg.pretty
      ? { transport: { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:HH:MM:ss.l" } } }
      : {}),
  };
}

/**
 * The process logger. JSON logs go to an asynchronous stdout destination: a synchronous
 * write per log line (several per request: Fastify's request lines and the telemetry line)
 * blocks the event loop that also streams tokens. Lines are not held back to fill a batch
 * (no minLength): each is written as soon as the previous write finishes, so a quiet instance
 * still shows its logs at once. Shutdown waits for logger.flush(); pino flushes synchronously
 * on process exit. LOG_PRETTY uses its own transport.
 */
export function createLogger(cfg: LoggerConfig): Logger {
  const opts = createLoggerOptions(cfg);
  if (cfg.pretty) return pino(opts);
  return pino(opts, pino.destination({ dest: 1, sync: false }));
}
