import { legacyParse } from "../legacy.mjs";

export function reportsHandler(req) {
  const q = legacyParse(req.query);
  return { route: "reports", page: Number(q.page ?? 1), q: q.q ?? null };
}
