import { test } from "node:test";
import assert from "node:assert/strict";
import { usersHandler } from "../src/routes/users.mjs";
import { ordersHandler } from "../src/routes/orders.mjs";
import { searchHandler } from "../src/routes/search.mjs";
import { productsHandler } from "../src/routes/products.mjs";
import { reportsHandler } from "../src/routes/reports.mjs";
import { adminHandler } from "../src/routes/admin.mjs";

const handlers = { users: usersHandler, orders: ordersHandler, search: searchHandler, products: productsHandler, reports: reportsHandler, admin: adminHandler };

for (const [name, handler] of Object.entries(handlers)) {
  test(`${name} reads page and q`, () => {
    assert.deepEqual(handler({ query: "?page=3&q=shoes" }), { route: name, page: 3, q: "shoes" });
    assert.deepEqual(handler({ query: "" }), { route: name, page: 1, q: null });
  });
}
