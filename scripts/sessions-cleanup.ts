/**
 * Session housekeeping: expire idle sessions and delete sessions that ended more
 * than N days ago (default: routing.session.retentionDays).
 *
 *   pnpm sessions:cleanup            # uses config/routing.json retention
 *   pnpm sessions:cleanup --days 7
 */
import { loadRoutingConfigFile } from "../src/core/routing/routing.config.js";
import { PostgresSessionStore } from "../src/core/sessions/session-store.postgres.js";
import { createDatabase } from "../src/database/client.js";

const url = process.env["DATABASE_URL"];
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const i = process.argv.indexOf("--days");
const cfg = loadRoutingConfigFile(process.env["ROUTING_CONFIG_PATH"] ?? "config/routing.json").session;
const days = i > 0 ? Number(process.argv[i + 1]) : cfg.retentionDays;
if (!Number.isFinite(days) || days <= 0) {
  console.error("--days must be a positive number");
  process.exit(1);
}

const db = createDatabase(url, { max: 1 });
try {
  const store = new PostgresSessionStore(db);
  const now = new Date();
  const expired = await store.expireIdle(new Date(now.getTime() - cfg.idleTimeoutMs), now);
  const deleted = await store.deleteEndedBefore(new Date(now.getTime() - days * 86_400_000));
  console.log(JSON.stringify({ expired, deleted, retentionDays: days }));
} finally {
  await db.close();
}
