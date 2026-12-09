import { parseQuery } from "../query.mjs";

export function productsHandler(req) {
  const q = parseQuery(req.query);
  return { route: "products", page: Number(q.page ?? 1), q: q.q ?? null };
}
