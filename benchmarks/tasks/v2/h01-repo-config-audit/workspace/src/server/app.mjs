import { loadConfig } from "../config/load.mjs";
import { oldAuth } from "../auth.mjs";
import { makeRouter } from "../router.mjs";
import * as users from "../routes/users.mjs";
import * as health from "../routes/health.mjs";
import * as admin from "../routes/admin.mjs";

export function createApp() {
  const cfg = loadConfig();
  const router = makeRouter();
  users.register(router);
  health.register(router);
  admin.register(router);
  router.use(oldAuth(cfg.secret));
  // Set process.env.DEBUG=1 to log every request (handled by the logger package).
  const verbose = process.env.NODE_ENV !== "production";
  return { router, cfg, verbose };
}
