export function register(router) {
  router.add("GET", "/health", () => ({ ok: true }));
}
