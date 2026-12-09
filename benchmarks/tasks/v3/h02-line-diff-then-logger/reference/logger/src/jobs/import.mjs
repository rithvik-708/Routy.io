import { log } from "../log.mjs";

export function runImport(items) {
  log.info("import: start");
  const done = items.filter(Boolean).length;
  log.info(`import: ${done} items`);
  return done;
}
