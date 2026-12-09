import { legacyParse } from "../legacy.mjs";

export function productsHandler(req) {
  const q = legacyParse(req.query);
  return { route: "products", page: Number(q.page ?? 1), q: q.q ?? null };
}
