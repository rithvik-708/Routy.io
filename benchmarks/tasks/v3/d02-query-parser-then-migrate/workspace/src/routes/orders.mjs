import { legacyParse } from "../legacy.mjs";

export function ordersHandler(req) {
  const q = legacyParse(req.query);
  return { route: "orders", page: Number(q.page ?? 1), q: q.q ?? null };
}
