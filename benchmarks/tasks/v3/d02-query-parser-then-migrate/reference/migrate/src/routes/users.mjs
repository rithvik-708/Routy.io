import { parseQuery } from "../query.mjs";

export function usersHandler(req) {
  const q = parseQuery(req.query);
  return { route: "users", page: Number(q.page ?? 1), q: q.q ?? null };
}
