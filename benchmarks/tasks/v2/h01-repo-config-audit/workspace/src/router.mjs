export function makeRouter() {
  const routes = [];
  const middleware = [];
  return {
    add: (method, path, fn) => routes.push({ method, path, fn }),
    use: (fn) => middleware.push(fn),
    routes,
  };
}
