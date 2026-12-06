import { getUserName } from "./users/names.mjs";

export const greeting = (u) => "Hi " + getUserName(u) + ",";
