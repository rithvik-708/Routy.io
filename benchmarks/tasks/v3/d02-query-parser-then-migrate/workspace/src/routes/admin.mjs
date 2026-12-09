import { legacyParse } from "../legacy.mjs";

export function adminHandler(req) {
  const q = legacyParse(req.query);
  return { route: "admin", page: Number(q.page ?? 1), q: q.q ?? null };
}
