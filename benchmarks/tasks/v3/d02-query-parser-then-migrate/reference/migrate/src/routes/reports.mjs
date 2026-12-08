import { parseQuery } from "../query.mjs";

export function reportsHandler(req) {
  const q = parseQuery(req.query);
  return { route: "reports", page: Number(q.page ?? 1), q: q.q ?? null };
}
