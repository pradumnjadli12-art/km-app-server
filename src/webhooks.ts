import type { FastifyInstance } from 'fastify';
import { LRUCache } from 'lru-cache';

import type { Catalogue } from './catalogue.ts';
import type { Config } from './config.ts';
import type { Orders } from './orders.ts';
import type { Admin } from './shopify/admin.ts';
import { INVENTORY_ITEM_PRODUCT_QUERY } from './shopify/documents.ts';
import { isSigned } from './signatures.ts';

/** What the server asks Shopify to report. `npm run webhooks` signs up for these. */
export const SHOPIFY_TOPICS = [
  'ORDERS_CREATE',
  'INVENTORY_LEVELS_UPDATE',
  'PRODUCTS_UPDATE',
  'PRODUCTS_DELETE',
];

export const SHOPIFY_WEBHOOK_PATH = '/webhooks/shopify';

type Options = { config: Config; catalogue: Catalogue; orders: Orders; admin: Admin };

type ShopifyPayload = {
  id?: number;
  inventory_item_id?: number;
  line_items?: { product_id: number | null }[];
};

type RazorpayPayload = {
  payload?: {
    order?: { entity?: { id?: string } };
    payment?: { entity?: { order_id?: string | null } };
  };
};

const productGid = (id: number) => `gid://shopify/Product/${id}`;

export async function webhooks(app: FastifyInstance, options: Options) {
  const { config, catalogue, orders, admin } = options;

  // Signatures cover the body exactly as it was sent.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) =>
    done(null, body)
  );

  /** Both services send a webhook again when they are unsure that it arrived. */
  const handled = new LRUCache<string, true>({ max: 10_000 });
  const isRepeat = (id: unknown) => {
    if (typeof id !== 'string') return false;
    if (handled.has(id)) return true;
    handled.set(id, true);
    return false;
  };

  async function handleShopify(topic: unknown, payload: ShopifyPayload) {
    switch (topic) {
      case 'orders/create':
        orders.seenInShopify(`gid://shopify/Order/${payload.id}`);
        catalogue.forget(
          (payload.line_items ?? []).flatMap(({ product_id }) =>
            product_id ? [productGid(product_id)] : []
          )
        );
        return;
      case 'products/update':
      case 'products/delete':
        if (payload.id) catalogue.forget([productGid(payload.id)]);
        return;
      case 'inventory_levels/update': {
        const { inventoryItem } = await admin<{
          inventoryItem: { variants: { nodes: { product: { id: string } }[] } } | null;
        }>(INVENTORY_ITEM_PRODUCT_QUERY, {
          id: `gid://shopify/InventoryItem/${payload.inventory_item_id}`,
        });
        catalogue.forget(inventoryItem?.variants.nodes.map(({ product }) => product.id) ?? []);
      }
    }
  }

  app.post<{ Body: Buffer }>(SHOPIFY_WEBHOOK_PATH, async (request, reply) => {
    if (!config.adminApp) return reply.code(503).send();
    const { headers, body } = request;
    if (!isSigned(body, headers['x-shopify-hmac-sha256'], config.adminApp.secret, 'base64')) {
      return reply.code(401).send();
    }
    if (!isRepeat(headers['x-shopify-webhook-id'])) {
      // Not awaited: Shopify waits five seconds at most.
      handleShopify(headers['x-shopify-topic'], JSON.parse(body.toString())).catch((error) => {
        request.log.warn({ err: error }, 'Shopify webhook: refreshing the whole catalogue instead');
        catalogue.forget();
      });
    }
    return reply.code(200).send();
  });

  app.post<{ Body: Buffer }>('/webhooks/razorpay', async (request, reply) => {
    if (!config.razorpayWebhookSecret) return reply.code(503).send();
    const { headers, body } = request;
    if (!isSigned(body, headers['x-razorpay-signature'], config.razorpayWebhookSecret, 'hex')) {
      return reply.code(401).send();
    }
    const { payload } = JSON.parse(body.toString()) as RazorpayPayload;
    const orderId = payload?.payment?.entity?.order_id ?? payload?.order?.entity?.id;
    if (orderId && !isRepeat(headers['x-razorpay-event-id'])) {
      orders.paymentReported(orderId).catch((error) => {
        request.log.warn({ err: error }, 'Razorpay webhook could not be handled');
      });
    }
    return reply.code(200).send();
  });
}
