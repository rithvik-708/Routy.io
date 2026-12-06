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

export function createLogger(cfg: LoggerConfig): Logger {
  return pino(createLoggerOptions(cfg));
}
