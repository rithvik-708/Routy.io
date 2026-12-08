import { taxRate } from "../services/tax.mjs";

export const money = (c) => "$" + (c / 100).toFixed(2) + (taxRate() ? " incl. tax" : "");
