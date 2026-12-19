import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { ApiError } from './api-error.ts';
import { Catalogue, isCatalogueQuery } from './catalogue.ts';
import { CartProblem, createCheckout } from './checkout.ts';
import type { Config } from './config.ts';
import { Orders } from './orders.ts';
import { createRazorpay } from './razorpay.ts';
import { createAdmin } from './shopify/admin.ts';
import { createStorefront } from './shopify/storefront.ts';
import { isSame } from './signatures.ts';
import { StockHolds } from './stock-holds.ts';
import { setTestStock } from './test-stock.ts';
import { webhooks } from './webhooks.ts';

/** Never ask Shopify for more products than this at once. */
const MAX_PRODUCTS = 50;

/** Many shoppers on one mobile network can share an address, so this is generous. */
const MAX_CHECKOUT_CALLS_PER_MINUTE = 120;

const CHECK_ORDERS_EVERY_MS = 15_000;

const CART_ID = '^gid://shopify/Cart/[^/\\s]{1,200}$';
const ORDER_ID = '^order_\\w{1,40}$';
const VARIANT_ID = '^gid://shopify/ProductVariant/\\d+$';

export async function buildApp(config: Config, logger: FastifyServerOptions['logger'] = false) {
  const app = Fastify({
    logger,
    trustProxy: (_address, hop) => hop < config.proxyHops,
    bodyLimit: 1_000_000,
  });
  const storefront = createStorefront(config);
  const admin = createAdmin(config);
  const razorpay = createRazorpay(config);
  const catalogue = new Catalogue(storefront);
  const holds = new StockHolds();
  const orders = new Orders({ razorpay, admin, catalogue, holds, log: app.log });
  const startCheckout = createCheckout({ config, storefront, admin, razorpay, holds, orders });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof CartProblem) {
      return reply.code(409).send({ error: error.code, message: error.message });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: 'bad_request', message: error.message });
    }
    request.log.error({ err: error }, 'Request failed');
    const isUpstream = error instanceof ApiError;
    return reply
      .code(isUpstream ? (error.isSlowDown ? 503 : 502) : 500)
      .send({ error: isUpstream ? 'upstream_failed' : 'server_error' });
  });

  app.get('/health', () => ({ ok: true }));

  /** What the app needs to know before checkout. The key ID is public. */
  app.get('/config', () => ({ razorpay: config.isRazorpayOn }));

  app.post<{ Params: { name: string }; Body: Record<string, unknown> }>(
    '/catalogue/:name',
    {
      bodyLimit: 20_000,
      schema: {
        body: {
          type: 'object',
          properties: {
            first: { type: 'integer', minimum: 1, maximum: MAX_PRODUCTS },
            ids: { type: 'array', maxItems: MAX_PRODUCTS },
          },
        },
      },
    },
    async (request, reply) => {
      const { name } = request.params;
      if (!isCatalogueQuery(name)) return reply.code(404).send({ error: 'unknown_query' });
      const { body, source } = await catalogue.read(name, request.body, request.ip);
      return reply.header('x-cache', source).type('application/json').send(body);
    }
  );

  await app.register(async (checkout) => {
    await checkout.register(rateLimit, {
      max: MAX_CHECKOUT_CALLS_PER_MINUTE,
      timeWindow: '1 minute',
    });

    checkout.post<{ Body: { cartId: string } }>(
      '/checkout/razorpay',
      {
        schema: {
          body: {
            type: 'object',
            required: ['cartId'],
            properties: { cartId: { type: 'string', pattern: CART_ID } },
          },
        },
      },
      async (request, reply) => {
        if (!config.isRazorpayOn) return reply.code(503).send({ error: 'razorpay_off' });
        return startCheckout(request.body.cartId, request.ip);
      }
    );

    // Also works while Razorpay is switched off, for shoppers who were already paying.
    checkout.post<{ Body: { orderId: string; isClosed: boolean } }>(
      '/checkout/razorpay/result',
      {
        schema: {
          body: {
            type: 'object',
            required: ['orderId', 'isClosed'],
            properties: {
              orderId: { type: 'string', pattern: ORDER_ID },
              isClosed: { type: 'boolean' },
            },
          },
        },
      },
      async ({ body: { orderId, isClosed } }) => {
        const result = await orders.settle(orderId);
        if (isClosed && result.status === 'unpaid') orders.abandon(orderId);
        return result;
      }
    );
  });

  await app.register(webhooks, { config, catalogue, orders, admin });
  if (config.adminKey) await app.register(adminRoutes, { adminKey: config.adminKey });

  /** For the person running the test, with the header `Authorization: Bearer <SERVER_ADMIN_KEY>`. */
  async function adminRoutes(routes: FastifyInstance, { adminKey }: { adminKey: string }) {
    routes.addHook('onRequest', async (request, reply) => {
      if (!isSame(request.headers.authorization ?? '', `Bearer ${adminKey}`)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
    });

    routes.get('/admin/orders', () => orders.report());

    routes.post<{ Body: { variantId: string; quantity: number } }>(
      '/admin/stock',
      {
        schema: {
          body: {
            type: 'object',
            required: ['variantId', 'quantity'],
            properties: {
              variantId: { type: 'string', pattern: VARIANT_ID },
              quantity: { type: 'integer', minimum: 0, maximum: 1000 },
            },
          },
        },
      },
      async ({ body: { variantId, quantity } }, reply) => {
        if (!config.testStockVariantIds.includes(variantId)) {
          return reply.code(403).send({ error: 'not_a_test_variant' });
        }
        return setTestStock(admin, variantId, quantity);
      }
    );
  }

  const timer = setInterval(() => void orders.checkDue(), CHECK_ORDERS_EVERY_MS);
  timer.unref();
  app.addHook('onClose', () => clearInterval(timer));

  return app;
}
