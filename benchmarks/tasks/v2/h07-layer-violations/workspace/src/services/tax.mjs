import { env } from "../util/env.mjs";

export const taxRate = () => Number(env("TAX") ?? 0);
