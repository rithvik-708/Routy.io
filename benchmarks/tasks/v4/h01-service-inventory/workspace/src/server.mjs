import { config } from "./config/index.mjs";
import { connect } from "./db.mjs";
import { log } from "./logger.mjs";

const mode = process.env.NODE_ENV ?? "development";

export function start() {
  connect();
  log(`listening on ${config.port} (${mode})`);
}
