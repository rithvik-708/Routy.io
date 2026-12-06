import { env } from "../util/env.mjs";

export const db = { carts: { c1: ["a"] }, prices: { a: 250 }, url: env("DB_URL") };
