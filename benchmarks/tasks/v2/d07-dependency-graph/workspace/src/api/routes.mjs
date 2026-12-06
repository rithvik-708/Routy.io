import { placeOrder } from "../orders/service.mjs";
import { findUser } from "../users/repo.mjs";

export const routes = { "POST /orders": placeOrder, "GET /users/:id": findUser };
