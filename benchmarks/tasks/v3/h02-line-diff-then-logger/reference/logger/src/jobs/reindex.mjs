import { log } from "../log.mjs";

export function runReindex(items) {
  log.info("reindex: start");
  const done = items.filter(Boolean).length;
  log.info(`reindex: ${done} items`);
  return done;
}
