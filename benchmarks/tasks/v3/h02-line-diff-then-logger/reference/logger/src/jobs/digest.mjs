import { log } from "../log.mjs";

export function runDigest(items) {
  log.info("digest: start");
  const done = items.filter(Boolean).length;
  log.info(`digest: ${done} items`);
  return done;
}
