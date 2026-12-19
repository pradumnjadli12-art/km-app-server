import { loadConfig } from '../src/config.ts';

type Call = { url: string; headers: Headers; body: string };
type Payment = { id: string; status: string; method?: string };

export const VARIANT = 'gid://shopify/ProductVariant/11';
export const PRODUCT = 'gid://shopify/Product/1';

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/** Stands in for Shopify and Razorpay. Tests change its fields to make things go wrong. */
export class FakeApis {
  calls: Call[] = [];
  stock = 5;
  storefrontStatus = 200;
  /** Razorpay order ID to its payments. */
  payments: Record<string, Payment[]> = {};
  /** Razorpay order ID to its notes. */
  notes: Record<string, Record<string, string>> = {};
  magicStatus = 200;
  completeStatus = 200;
  adminHasOrder = true;
  #orderCount = 0;
  #realFetch = globalThis.fetch;

  install() {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const call = {
        url: String(url),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ''),
      };
      this.calls.push(call);
      // Real answers take a moment, which is when things that run together get mixed up.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return this.#answer(call);
    }) as typeof fetch;
  }

  restore() {
    globalThis.fetch = this.#realFetch;
  }

  count = (part: string) => this.calls.filter(({ url, body }) => (url + body).includes(part)).length;

  #answer({ url, body }: Call): Response {
    const { pathname } = new URL(url);
    if (pathname === '/admin/oauth/access_token') {
      return json({ access_token: 'admin-token', scope: '', expires_in: 86399 });
    }
    if (pathname.startsWith('/admin/api/')) return json({ data: this.#admin(JSON.parse(body)) });
    if (pathname.startsWith('/api/')) {
      if (this.storefrontStatus !== 200) return json({}, this.storefrontStatus);
      return json({ data: this.#storefront(JSON.parse(body)) });
    }
    return this.#razorpay(pathname.replace('/v1', ''), body);
  }

  #storefront({ query, variables }: { query: string; variables: { id: string } }) {
    if (!query.includes('CheckoutCart')) return { product: { id: PRODUCT, title: 'Shoe' } };
    const merchandise = { id: VARIANT, availableForSale: true, product: { id: PRODUCT } };
    return {
      cart: {
        id: variables.id,
        note: null,
        attributes: [],
        discountCodes: [{ code: 'TENOFF', applicable: true }],
        lines: { nodes: [{ quantity: 1, attributes: [], merchandise }] },
      },
    };
  }

  #admin({ query, variables }: { query: string; variables: { id: string } }) {
    if (query.includes('VariantStock')) {
      return {
        nodes: [
          {
            id: VARIANT,
            sellableOnlineQuantity: this.stock,
            inventoryPolicy: 'DENY',
            inventoryItem: { tracked: true },
          },
        ],
      };
    }
    if (query.includes('OrderCheck')) {
      return { order: this.adminHasOrder ? { id: variables.id, name: '#1001', cancelledAt: null } : null };
    }
    if (query.includes('InventoryItemProduct')) {
      return { inventoryItem: { variants: { nodes: [{ product: { id: PRODUCT } }] } } };
    }
    if (query.includes('VariantLevel')) {
      const level = { location: { id: 'gid://shopify/Location/1' }, quantities: [{ quantity: 5 }] };
      return {
        productVariant: {
          inventoryItem: { id: 'gid://shopify/InventoryItem/1', inventoryLevels: { nodes: [level] } },
        },
      };
    }
    return { inventorySetQuantities: { userErrors: [] } };
  }

  #razorpay(path: string, body: string): Response {
    const refused = (status: number) => json({ error: { description: 'Refused' } }, status);
    if (path === '/magic/checkout/shopify') {
      return this.magicStatus === 200
        ? json({ shopify_checkout_id: 'gid://shopify/Cart/x' })
        : refused(this.magicStatus);
    }
    if (path === '/magic/order/shopify') {
      this.#orderCount += 1;
      const id = `order_${this.#orderCount}`;
      this.notes[id] = { cart_id: 'x' };
      return json({ order_id: id, preferences: null });
    }
    if (path === '/1cc/shopify/complete') {
      if (this.completeStatus !== 200) return refused(this.completeStatus);
      this.notes[JSON.parse(body).razorpay_order_id].shopify_order_id = '900';
      return json({ id: 900, order_id: '#1001' });
    }
    const [, , id, isPayments] = path.split('/');
    if (isPayments) return json({ items: this.payments[id] ?? [] });
    return json({ id, amount: 59900, currency: 'INR', notes: this.notes[id] ?? [] });
  }
}

export const ALL_KEYS = {
  SHOPIFY_STORE_DOMAIN: 'test.myshopify.com',
  SHOPIFY_STOREFRONT_PRIVATE_TOKEN: 'private',
  SHOPIFY_CLIENT_ID: 'client',
  SHOPIFY_CLIENT_SECRET: 'client-secret',
  RAZORPAY_KEY_ID: 'rzp_test_1',
  RAZORPAY_KEY_SECRET: 'key-secret',
  RAZORPAY_WEBHOOK_SECRET: 'hook-secret',
  RAZORPAY_ENABLED: 'true',
  SERVER_ADMIN_KEY: 'operator',
  TEST_STOCK_VARIANT_IDS: VARIANT,
};

export const testConfig = (env: NodeJS.ProcessEnv = ALL_KEYS) => ({
  ...loadConfig(env),
  backoffMs: [1, 1, 1],
});
