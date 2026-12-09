import { log } from "../log.mjs";

export function runSync(items) {
  log.info("sync: start");
  const done = items.filter(Boolean).length;
  log.info(`sync: ${done} items`);
  return done;
}
