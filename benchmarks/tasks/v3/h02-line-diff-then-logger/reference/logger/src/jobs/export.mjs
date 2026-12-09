import { log } from "../log.mjs";

export function runExport(items) {
  log.info("export: start");
  const done = items.filter(Boolean).length;
  log.info(`export: ${done} items`);
  return done;
}
