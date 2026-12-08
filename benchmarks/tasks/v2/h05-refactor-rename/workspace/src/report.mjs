import { getUserName } from "./users/names.mjs";

export const reportLine = (u, n) => getUserName(u) + ": " + n;
