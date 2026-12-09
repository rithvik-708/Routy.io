import { legacyParse } from "../legacy.mjs";

export function searchHandler(req) {
  const q = legacyParse(req.query);
  return { route: "search", page: Number(q.page ?? 1), q: q.q ?? null };
}
