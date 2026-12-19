import type { Config } from './config.ts';
import type { Orders } from './orders.ts';
import type { Razorpay } from './razorpay.ts';
import type { Admin } from './shopify/admin.ts';
import {
  CHECKOUT_CART_QUERY,
  VARIANT_STOCK_QUERY,
  type CheckoutCart,
  type VariantStock,
} from './shopify/documents.ts';
import type { Storefront } from './shopify/storefront.ts';
import type { StockHolds } from './stock-holds.ts';

/** The payment screen closes by itself after this long. */
const PAY_WITHIN_SECONDS = 10 * 60;

/** A little longer, for a payment made in the last second. */
const HOLD_MS = (PAY_WITHIN_SECONDS + 2 * 60) * 1000;

/** The cart itself is the reason that checkout cannot start. Paying another way would not help. */
export class CartProblem extends Error {
  readonly code: 'cart_empty' | 'sold_out';

  constructor(code: CartProblem['code'], message: string) {
    super(message);
    this.code = code;
  }
}

type Options = {
  config: Config;
  storefront: Storefront;
  admin: Admin;
  razorpay: Razorpay;
  holds: StockHolds;
  orders: Orders;
};

/** Prepares a Razorpay payment for a cart and keeps its stock aside. */
export function createCheckout({ config, storefront, admin, razorpay, holds, orders }: Options) {
  /** How many of each variant Shopify can still sell. Those that never run out are left out. */
  async function sellableStock(variantIds: string[]) {
    const { nodes } = await admin<{ nodes: (VariantStock | null)[] }>(VARIANT_STOCK_QUERY, {
      ids: variantIds,
    });
    return new Map(
      nodes
        .filter((node) => node !== null)
        .filter((node) => node.inventoryItem.tracked && node.inventoryPolicy === 'DENY')
        .map((node) => [node.id, node.sellableOnlineQuantity])
    );
  }

  return async function startCheckout(cartId: string, shopperIp: string) {
    const { cart } = await storefront<{ cart: CheckoutCart | null }>(
      CHECKOUT_CART_QUERY,
      { id: cartId },
      shopperIp
    );
    if (!cart || cart.lines.nodes.length === 0) {
      throw new CartProblem('cart_empty', 'Your cart is empty.');
    }
    const lines = cart.lines.nodes;
    const quantities = new Map<string, number>();
    for (const { quantity, merchandise } of lines) {
      quantities.set(merchandise.id, (quantities.get(merchandise.id) ?? 0) + quantity);
    }
    if (lines.some((line) => line.quantity === 0 || !line.merchandise.availableForSale)) {
      throw new CartProblem('sold_out', 'Remove the sold-out items to check out.');
    }
    const stock = await sellableStock([...quantities.keys()]);
    if (holds.hold(cartId, quantities, stock, HOLD_MS).length > 0) {
      throw new CartProblem(
        'sold_out',
        'Someone else is paying for the last of an item in your cart. Change your cart, or try again in a few minutes.'
      );
    }

    try {
      const orderId = await razorpay.createMagicOrder(cart);
      orders.track(orderId, {
        cartId,
        productIds: lines.map(({ merchandise }) => merchandise.product.id),
      });
      const { amount, currency } = await razorpay.fetchOrder(orderId);
      return {
        orderId,
        amount,
        currency,
        keyId: config.razorpay?.id ?? '',
        couponCode: cart.discountCodes.find(({ applicable }) => applicable)?.code,
        payWithinSeconds: PAY_WITHIN_SECONDS,
      };
    } catch (error) {
      holds.release(cartId);
      throw error;
    }
  };
}
