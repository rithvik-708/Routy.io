import { parseQuery } from "../query.mjs";

export function ordersHandler(req) {
  const q = parseQuery(req.query);
  return { route: "orders", page: Number(q.page ?? 1), q: q.q ?? null };
}
