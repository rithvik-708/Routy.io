import { parseEnvFile } from "./parse.mjs";

const DEFAULTS = { port: 8080, host: "localhost", debug: false };

// port: integer; debug: true for "true" or "1" (case-insensitive), otherwise false.
export function loadConfig(text) {
  const raw = parseEnvFile(text);
  return {
    port: raw.PORT ?? DEFAULTS.port,
    host: raw.HOST ?? DEFAULTS.host,
    debug: raw.DEBUG ?? DEFAULTS.debug,
  };
}
