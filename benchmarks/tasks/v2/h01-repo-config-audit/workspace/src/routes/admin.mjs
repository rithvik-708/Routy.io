import { oldAuth } from "../auth.mjs";

const clearCache = () => true;

export function register(router) {
  const guard = oldAuth("admin-only");
  router.add("GET", "/admin/stats", (req) => guard(req) && { users: 0 });
  router.add("POST", "/admin/reindex", (req) => guard(req));
  // router.add("DELETE", "/admin/cache", clearCache);
}
