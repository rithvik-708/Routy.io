import { existsSync, readFileSync } from "node:fs";
import { DEFAULTS } from "./defaults.mjs";

export function loadConfig(env = process.env) {
  const file = existsSync("config.json") ? JSON.parse(readFileSync("config.json", "utf8")) : {};
  return {
    port: Number(env.PORT ?? file.port ?? DEFAULTS.port),
    logLevel: env.LOG_LEVEL ?? file.logLevel ?? DEFAULTS.logLevel,
    secret: env.SECRET_KEY,
  };
}
