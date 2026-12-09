import { withAuth } from "../auth.mjs";

export const handler = withAuth((req) => ({ status: 200, user: req.user }));
