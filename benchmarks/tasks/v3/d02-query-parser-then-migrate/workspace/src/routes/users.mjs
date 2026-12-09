import { legacyParse } from "../legacy.mjs";

export function usersHandler(req) {
  const q = legacyParse(req.query);
  return { route: "users", page: Number(q.page ?? 1), q: q.q ?? null };
}
