import { db } from "../db.mjs";
import { format } from "../util/money.mjs";

export const exportAll = () => format(db.get("orders", "*").length ?? 0);
