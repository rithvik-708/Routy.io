import { DEFAULTS } from "./defaults.mjs";

export const config = { ...DEFAULTS, port: Number(process.env.APP_PORT ?? 8081) };
