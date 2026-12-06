import { getUserName } from "../users/names.mjs";

export const listUsers = (users) => users.map(getUserName).sort();
