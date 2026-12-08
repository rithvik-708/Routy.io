import { parseQuery } from "../query.mjs";

export function searchHandler(req) {
  const q = parseQuery(req.query);
  return { route: "search", page: Number(q.page ?? 1), q: q.q ?? null };
}
