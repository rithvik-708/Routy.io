import { log } from "../log.mjs";

export function runCleanup(items) {
  log.info("cleanup: start");
  const done = items.filter(Boolean).length;
  log.info(`cleanup: ${done} items`);
  return done;
}
