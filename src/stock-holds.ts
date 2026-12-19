/**
 * Keeps stock aside for shoppers who are paying. With Razorpay the money comes before the Shopify
 * order, so without this two shoppers could both pay for the last pair.
 *
 * Held in memory: it only works while a single server instance handles all Razorpay checkouts.
 */
export class StockHolds {
  #holds = new Map<string, { quantities: Map<string, number>; until: number }>();

  /**
   * Holds the quantities for a cart, instead of what it held before. When there is not enough of
   * something it holds nothing and returns those variants. `stock` is what Shopify can still sell;
   * variants that never run out are not in it.
   */
  hold(
    cartId: string,
    quantities: Map<string, number>,
    stock: Map<string, number>,
    forMs: number
  ): string[] {
    this.#holds.delete(cartId);
    const short = [...quantities].filter(([variantId, quantity]) => {
      const left = stock.get(variantId);
      return left !== undefined && quantity > left - this.#heldCount(variantId);
    });
    if (short.length === 0) this.#holds.set(cartId, { quantities, until: Date.now() + forMs });
    return short.map(([variantId]) => variantId);
  }

  #heldCount(variantId: string) {
    let count = 0;
    for (const [cartId, { quantities, until }] of this.#holds) {
      if (until <= Date.now()) this.#holds.delete(cartId);
      else count += quantities.get(variantId) ?? 0;
    }
    return count;
  }

  release(cartId: string) {
    this.#holds.delete(cartId);
  }

  /** For an order that was just placed: covers the moment until Shopify's own stock shows it. */
  releaseSoon(cartId: string, inMs: number) {
    const hold = this.#holds.get(cartId);
    if (hold) hold.until = Math.min(hold.until, Date.now() + inMs);
  }
}
