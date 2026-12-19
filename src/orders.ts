import type { FastifyBaseLogger } from 'fastify';
import { LRUCache } from 'lru-cache';

import type { Catalogue } from './catalogue.ts';
import type { Razorpay, RazorpayPayment } from './razorpay.ts';
import type { Admin } from './shopify/admin.ts';
import { ORDER_QUERY } from './shopify/documents.ts';
import type { StockHolds } from './stock-holds.ts';

const MINUTE = 60_000;

/** When to look at an order again after checkout opened, whether or not the app was heard from. */
const CHECK_AFTER_MS = [1, 3, 10, 30, 120, 720].map((minutes) => minutes * MINUTE);

/** Gives the app the first chance to report a payment Razorpay tells us about. */
const CHECK_AFTER_WEBHOOK_MS = 20_000;

/** Shopify's stock shows a new order within this time. */
const STOCK_UPDATE_MS = 15_000;

/** Enough for the orders of several days. */
const MAX_REMEMBERED = 5000;

export type Settled =
  /** The Shopify order exists. */
  | { status: 'confirmed'; orderName?: string }
  /** The money is in, but the Shopify order is not there yet. */
  | { status: 'paid' }
  /** The bank has not answered yet, so the shopper may still turn out to have paid. */
  | { status: 'in_progress' }
  | { status: 'unpaid' };

type Tracked = {
  razorpayOrderId: string;
  startedAt: number;
  cartId?: string;
  productIds: string[];
  status: 'open' | Settled['status'];
  shopifyOrderId?: string;
  orderName?: string;
  /** Who confirmed that the Shopify order exists. */
  confirmedBy?: 'admin' | 'webhook';
  problem?: string;
  checks: number;
  nextCheckAt: number;
};

/** Cash on delivery stays pending until the courier has the money. */
const isPaid = ({ status, method }: RazorpayPayment) =>
  status === 'captured' || status === 'authorized' || (status === 'pending' && method === 'cod');

const isUndecided = ({ status }: RazorpayPayment) => status === 'created' || status === 'pending';

type Options = {
  razorpay: Razorpay;
  admin: Admin;
  catalogue: Catalogue;
  holds: StockHolds;
  log: FastifyBaseLogger;
};

/** Makes sure that every payment made through Razorpay ends in a Shopify order. */
export class Orders {
  #options: Options;
  #tracked = new LRUCache<string, Tracked>({ max: MAX_REMEMBERED });
  #settling = new Map<string, Promise<Settled>>();
  /** Orders Shopify told us about, which can be before we know that they are ours. */
  #seenInShopify = new LRUCache<string, true>({ max: MAX_REMEMBERED });

  constructor(options: Options) {
    this.#options = options;
  }

  track(razorpayOrderId: string, details: { cartId?: string; productIds?: string[] } = {}) {
    const now = Date.now();
    const order: Tracked = {
      razorpayOrderId,
      startedAt: now,
      cartId: details.cartId,
      productIds: details.productIds ?? [],
      status: 'open',
      checks: 0,
      nextCheckAt: now + CHECK_AFTER_MS[0],
    };
    this.#tracked.set(razorpayOrderId, order);
    return order;
  }

  /**
   * Asks Razorpay what became of an order, and creates its Shopify order when it was paid. Safe to
   * call again and again. Throws an ApiError when Razorpay cannot be reached.
   */
  settle(razorpayOrderId: string): Promise<Settled> {
    // Two at once could create the Shopify order twice.
    const running = this.#settling.get(razorpayOrderId);
    if (running) return running;
    const settling = this.#settle(razorpayOrderId).finally(() =>
      this.#settling.delete(razorpayOrderId)
    );
    this.#settling.set(razorpayOrderId, settling);
    return settling;
  }

  async #settle(razorpayOrderId: string): Promise<Settled> {
    const { razorpay, log } = this.#options;
    const order = await this.#find(razorpayOrderId);
    if (!order) return { status: 'unpaid' };
    if (order.status === 'confirmed') return { status: 'confirmed', orderName: order.orderName };

    const payments = await razorpay.fetchPayments(razorpayOrderId);
    const payment = payments.find(isPaid);
    if (!payment) {
      order.status = payments.some(isUndecided) ? 'in_progress' : 'unpaid';
      return { status: order.status };
    }

    order.status = 'paid';
    try {
      order.shopifyOrderId ??= await this.#shopifyOrderFor(razorpayOrderId, payment.id);
      await this.#confirm(order);
    } catch (error) {
      order.problem = error instanceof Error ? error.message : String(error);
      log.warn(
        { razorpayOrderId, paymentId: payment.id, problem: order.problem },
        'Paid, but no confirmed Shopify order yet'
      );
      return { status: 'paid' };
    }
    return { status: 'confirmed', orderName: order.orderName };
  }

  /**
   * After a restart, orders from before it are found again at Razorpay. The same account may also
   * take the website's payments, which have no cart noted on them and are not ours to settle.
   */
  async #find(razorpayOrderId: string) {
    const known = this.#tracked.get(razorpayOrderId);
    if (known) return known;
    const { notes } = await this.#options.razorpay.fetchOrder(razorpayOrderId);
    if (Array.isArray(notes) || !notes.cart_id) return undefined;
    return this.#tracked.get(razorpayOrderId) ?? this.track(razorpayOrderId);
  }

  /** Razorpay creates the order by itself when nobody asks within 45 seconds, so look first. */
  async #shopifyOrderFor(razorpayOrderId: string, paymentId: string) {
    const { razorpay } = this.#options;
    const existing = async () => {
      const { notes } = await razorpay.fetchOrder(razorpayOrderId);
      return Array.isArray(notes) ? undefined : notes.shopify_order_id;
    };
    const id =
      (await existing()) ??
      (await razorpay.createShopifyOrder(razorpayOrderId, paymentId).catch(async (error) => {
        // It may have worked even though the answer got lost.
        const created = await existing();
        if (!created) throw error;
        return created;
      }));
    return `gid://shopify/Order/${id}`;
  }

  /** Razorpay saying that it created the order is not enough: Shopify has to know it. */
  async #confirm(order: Tracked) {
    const { admin, catalogue, holds, log } = this.#options;
    const id = order.shopifyOrderId ?? '';
    try {
      const data = await admin<{ order: { name: string; cancelledAt: string | null } | null }>(
        ORDER_QUERY,
        { id }
      );
      if (!data.order) throw new Error(`Shopify has no order ${id}.`);
      if (data.order.cancelledAt) throw new Error(`Shopify order ${data.order.name} is cancelled.`);
      order.orderName = data.order.name;
      order.confirmedBy = 'admin';
    } catch (error) {
      if (!this.#seenInShopify.has(id) || order.orderName) throw error;
      order.confirmedBy = 'webhook';
    }
    order.status = 'confirmed';
    order.problem = undefined;
    if (order.cartId) holds.releaseSoon(order.cartId, STOCK_UPDATE_MS);
    if (order.productIds.length > 0) catalogue.forget(order.productIds);
    log.info(
      { razorpayOrderId: order.razorpayOrderId, shopifyOrderId: id, by: order.confirmedBy },
      'Shopify order confirmed'
    );
  }

  /** Called for every new order in the store, whichever way it was placed. */
  seenInShopify(shopifyOrderId: string) {
    this.#seenInShopify.set(shopifyOrderId, true);
  }

  /** Gives back the stock of a checkout that the shopper closed without paying. */
  abandon(razorpayOrderId: string) {
    const cartId = this.#tracked.get(razorpayOrderId)?.cartId;
    if (cartId) this.#options.holds.release(cartId);
  }

  /** Called when Razorpay reports a payment. */
  async paymentReported(razorpayOrderId: string) {
    const order = await this.#find(razorpayOrderId);
    if (!order) return;
    order.nextCheckAt = Math.min(order.nextCheckAt, Date.now() + CHECK_AFTER_WEBHOOK_MS);
  }

  /** Settles what is due. Runs all the time, for shoppers who paid and then lost their connection. */
  async checkDue() {
    const now = Date.now();
    const due = [...this.#tracked.values()].filter(
      ({ status, nextCheckAt }) => status !== 'confirmed' && nextCheckAt <= now
    );
    for (const order of due) {
      order.checks += 1;
      const wait = CHECK_AFTER_MS[order.checks];
      order.nextCheckAt = wait === undefined ? Infinity : order.startedAt + wait;
      await this.settle(order.razorpayOrderId).catch((error: unknown) => {
        this.#options.log.warn({ err: error }, 'Could not check a Razorpay order');
      });
      if (order.status === 'paid' && order.nextCheckAt === Infinity) {
        this.#options.log.error(
          { razorpayOrderId: order.razorpayOrderId, problem: order.problem },
          'PAID WITHOUT SHOPIFY ORDER: create the order by hand or refund the payment'
        );
      }
    }
  }

  /** Newest first, for the person running the test. */
  report() {
    return [...this.#tracked.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(({ startedAt, razorpayOrderId, status, orderName, confirmedBy, shopifyOrderId, problem }) => ({
        startedAt: new Date(startedAt).toISOString(),
        razorpayOrderId,
        status,
        orderName,
        shopifyOrderId,
        confirmedBy,
        webhookReceived: Boolean(shopifyOrderId && this.#seenInShopify.has(shopifyOrderId)),
        problem,
      }));
  }
}
