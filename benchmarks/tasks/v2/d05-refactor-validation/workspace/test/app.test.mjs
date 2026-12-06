import { test } from "node:test";
import assert from "node:assert/strict";
import { createUser } from "../src/users.mjs";
import { createOrder } from "../src/orders.mjs";

test("users: valid", () => assert.deepEqual(createUser({ name: "Ana", email: "ana@x.io" }), { name: "Ana", email: "ana@x.io", role: "member" }));
test("users: missing field", () => assert.throws(() => createUser({ name: "Ana" }), { message: "missing field: email" }));
test("users: bad email", () => assert.throws(() => createUser({ name: "Ana", email: "nope" }), { message: "invalid email: nope" }));
test("orders: valid", () => assert.deepEqual(createOrder({ sku: "A1", qty: 2, email: "b@y.org" }), { sku: "A1", qty: 2, email: "b@y.org", status: "new" }));
test("orders: missing fields reported in order", () => assert.throws(() => createOrder({ qty: 1 }), { message: "missing field: sku" }));
test("orders: qty", () => assert.throws(() => createOrder({ sku: "A1", qty: 0, email: "b@y.org" }), { message: "qty must be a positive integer" }));
