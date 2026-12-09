import { withAuth } from "../auth.mjs";

export const handler = withAuth((req) => (req.user.admin ? { status: 200 } : { status: 403 }));
