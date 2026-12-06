export class Reservations {
  #byOrder = new Map(); // orderId -> Map(sku -> qty)

  add(orderId, sku, qty) {
    const m = this.#byOrder.get(orderId) ?? new Map();
    m.set(sku, (m.get(sku) ?? 0) + qty);
    this.#byOrder.set(orderId, m);
  }

  get(orderId) {
    return this.#byOrder.get(orderId) ?? null;
  }

  take(orderId) {
    const m = this.#byOrder.get(orderId) ?? null;
    this.#byOrder.delete(orderId);
    return m;
  }

  reserved(sku) {
    let total = 0;
    for (const m of this.#byOrder.values()) total += m.get(sku) ?? 0;
    return total;
  }
}
