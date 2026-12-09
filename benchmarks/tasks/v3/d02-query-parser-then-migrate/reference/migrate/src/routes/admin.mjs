import { parseQuery } from "../query.mjs";

export function adminHandler(req) {
  const q = parseQuery(req.query);
  return { route: "admin", page: Number(q.page ?? 1), q: q.q ?? null };
}
