import { displayName } from "../users/names.mjs";

export const listUsers = (users) => users.map(displayName).sort();
