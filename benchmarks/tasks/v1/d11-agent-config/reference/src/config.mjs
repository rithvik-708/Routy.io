import { parseEnvFile } from "./parse.mjs";

const DEFAULTS = { port: 8080, host: "localhost", debug: false };

export function loadConfig(text) {
  const raw = parseEnvFile(text);
  return {
    port: raw.PORT !== undefined ? Number.parseInt(raw.PORT, 10) : DEFAULTS.port,
    host: raw.HOST ?? DEFAULTS.host,
    debug: raw.DEBUG !== undefined ? ["true", "1"].includes(raw.DEBUG.toLowerCase()) : DEFAULTS.debug,
  };
}
