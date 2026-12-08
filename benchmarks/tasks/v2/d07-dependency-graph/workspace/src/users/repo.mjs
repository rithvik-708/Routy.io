import { db } from "../db.mjs";
// import { avatarUrl } from "./avatar.mjs";  (disabled until the CDN is ready)

export const findUser = (id) => db.get("users", id);
