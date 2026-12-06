import { db } from "../db.mjs";

export const saveOrder = (o) => db.insert("orders", o);
