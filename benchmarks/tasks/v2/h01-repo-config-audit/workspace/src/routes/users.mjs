// oldAuth(...) is no longer needed here: the app applies it globally.
export function register(router) {
  router.add("GET", "/users", () => []);
  router.add("GET", "/users/:id", (id) => ({ id }));
  router.add("POST", "/users", (body) => body);
}
