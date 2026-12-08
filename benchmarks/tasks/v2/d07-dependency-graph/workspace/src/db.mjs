import { log } from "./util/log.mjs";

export const db = {
  insert: (t, r) => { log("insert " + t); return r; },
  get: (t, id) => ({ t, id }),
};
