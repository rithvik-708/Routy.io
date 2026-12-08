import { withAuth } from "../auth.mjs";

const list = (req) => ({ status: 200, orders: [], user: req.user });
export const handler = withAuth(list);
