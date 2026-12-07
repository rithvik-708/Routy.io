# inventory

`new Inventory({ sku: quantity, ... })` tracks stock and order reservations.

1. `available(sku)` = stock − quantity reserved by ALL open orders. An unknown SKU throws `Error("unknown sku: <SKU>")`.
2. `reserve(orderId, sku, qty)`: qty must be a positive integer (otherwise `RangeError`). Reserving more than is
   available throws `Error("insufficient stock: <SKU>")` and changes nothing.
3. An order may reserve several SKUs; reserving the same SKU again in the same order ADDS to its reservation.
4. `release(orderId)` frees all of that order's reservations and returns true; for an unknown order it returns false.
5. `commit(orderId)` permanently removes the order's reserved quantities from stock and closes the order (its
   reservations no longer count). An unknown order throws `Error("unknown order: <ID>")`. After a commit or release the
   order no longer exists: committing it again throws `unknown order`, and releasing it returns false.
6. `stock(sku)` returns the current stock (committed quantities removed).
