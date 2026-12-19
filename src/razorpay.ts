import { ApiError, fetchWithin } from './api-error.ts';
import type { Config } from './config.ts';
import type { CheckoutCart } from './shopify/documents.ts';

const API = 'https://api.razorpay.com/v1';

export type RazorpayOrder = {
  id: string;
  /** In paise. */
  amount: number;
  currency: string;
  /** An empty list when there are none. */
  notes: Record<string, string> | [];
};

export type RazorpayPayment = { id: string; status: string; method?: string };

const numericId = (gid: string) => Number(gid.split('/').pop());

const toObject = (attributes: { key: string; value?: string | null }[]) =>
  Object.fromEntries(attributes.map(({ key, value }) => [key, value ?? '']));

/**
 * Razorpay's API, with Magic Checkout for a headless Shopify store:
 * https://razorpay.com/docs/payments/magic-checkout/shopify/custom/react-native-android-integration
 */
export function createRazorpay({ razorpay: keys }: Config) {
  async function request<Data>(
    path: string,
    { body, isMagic = false, timeoutMs = 10_000 }: {
      body?: object;
      /** Magic Checkout's own endpoints take only the key ID. */
      isMagic?: boolean;
      timeoutMs?: number;
    } = {}
  ): Promise<Data> {
    if (!keys) throw new ApiError('The Razorpay keys are not set.');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (!isMagic) {
      const credentials = Buffer.from(`${keys.id}:${keys.secret}`).toString('base64');
      headers.Authorization = `Basic ${credentials}`;
    }
    const response = await fetchWithin(timeoutMs)(
      `${API}${path}${isMagic ? `?key_id=${encodeURIComponent(keys.id)}` : ''}`,
      { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) }
    );
    const answer = (await response.json().catch(() => null)) as
      | (Data & { error?: { description?: string } })
      | null;
    if (!response.ok || !answer) {
      const reason = answer?.error?.description ?? 'no reason given';
      throw new ApiError(`Razorpay ${path}: ${response.status}, ${reason}`, response.status);
    }
    return answer;
  }

  return {
    /** Returns the ID of the Razorpay order the app has to open. */
    async createMagicOrder(cart: CheckoutCart) {
      const { shopify_checkout_id } = await request<{ shopify_checkout_id: string }>(
        '/magic/checkout/shopify',
        {
          isMagic: true,
          body: {
            cart: {
              // In Razorpay's example this includes the cart's `?key=` part.
              token: cart.id.replace('gid://shopify/Cart/', ''),
              note: cart.note,
              attributes: toObject(cart.attributes),
              item_count: cart.lines.nodes.reduce((sum, { quantity }) => sum + quantity, 0),
              items: cart.lines.nodes.map(({ quantity, attributes, merchandise }) => ({
                id: numericId(merchandise.id),
                variant_id: numericId(merchandise.id),
                product_id: numericId(merchandise.product.id),
                quantity,
                properties: toObject(attributes),
              })),
            },
          },
        }
      );
      const { order_id } = await request<{ order_id: string }>('/magic/order/shopify', {
        isMagic: true,
        body: { shopify_checkout_id },
      });
      return order_id;
    },

    fetchOrder: (orderId: string) => request<RazorpayOrder>(`/orders/${orderId}`),

    async fetchPayments(orderId: string) {
      return (await request<{ items: RazorpayPayment[] }>(`/orders/${orderId}/payments`)).items;
    },

    /** Has Razorpay create the Shopify order for a payment. Returns that order's number in Shopify. */
    async createShopifyOrder(orderId: string, paymentId: string) {
      const { id } = await request<{ id: number }>('/1cc/shopify/complete', {
        isMagic: true,
        timeoutMs: 20_000,
        body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId },
      });
      return String(id);
    },
  };
}

export type Razorpay = ReturnType<typeof createRazorpay>;
