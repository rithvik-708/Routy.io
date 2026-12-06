import { db } from "./db.mjs";

export const loadCart = (id) => db.carts[id] ?? [];
