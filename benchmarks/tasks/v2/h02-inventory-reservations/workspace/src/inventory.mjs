import { Reservations } from "./reservations.mjs";

export class Inventory {
  #stock;
  #res = new Reservations();

  constructor(stock) {
    this.#stock = new Map(Object.entries(stock));
  }

  stock(sku) {
    return this.#stock.get(sku);
  }

  available(sku) {
    if (!this.#stock.has(sku)) throw new Error("unknown sku: " + sku);
    return this.#stock.get(sku) - this.#res.reserved(sku);
  }

  reserve(orderId, sku, qty) {
    if (qty > this.available(sku)) throw new Error("insufficient stock: " + sku);
    this.#res.add(orderId, sku, qty);
  }

  release(orderId) {
    return this.#res.take(orderId) !== null;
  }

  commit(orderId) {
    const m = this.#res.get(orderId);
    if (!m) return;
    for (const [sku, qty] of m) this.#stock.set(sku, this.#stock.get(sku) - qty);
  }
}
