import { log } from "../log.mjs";

export function runRotate(items) {
  log.info("rotate: start");
  const done = items.filter(Boolean).length;
  log.info(`rotate: ${done} items`);
  return done;
}
