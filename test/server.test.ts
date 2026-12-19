import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';

import { buildApp } from '../src/app.ts';
import { ALL_KEYS, FakeApis, PRODUCT, testConfig, VARIANT } from './fake-apis.ts';

let apis: FakeApis;
let app: Awaited<ReturnType<typeof buildApp>>;

const start = async (env?: NodeJS.ProcessEnv) => {
  await app?.close();
  app = await buildApp(testConfig(env));
};

beforeEach(async () => {
  apis = new FakeApis();
  apis.install();
  await start();
});

afterEach(async () => {
  await app.close();
  apis.restore();
});

const post = (url: string, payload: object, headers = {}) =>
  app.inject({ method: 'POST', url, payload, headers });
const product = (variables: object = { handle: 'shoe', stockCounts: false }) =>
  post('/catalogue/Product', variables);
const checkout = (cart: string) =>
  post('/checkout/razorpay', { cartId: `gid://shopify/Cart/${cart}?key=1` });
const result = async (orderId: string, isClosed = false) =>
  (await post('/checkout/razorpay/result', { orderId, isClosed })).json();
const pause = () => new Promise((resolve) => setTimeout(resolve, 40));

test('placeholder keys count as missing and leave only the catalogue on', async () => {
  const placeholders = Object.fromEntries(Object.keys(ALL_KEYS).map((name) => [name, 'demo_x']));
  await start({
    ...placeholders,
    SHOPIFY_STORE_DOMAIN: 'test.myshopify.com',
    SHOPIFY_STOREFRONT_PUBLIC_TOKEN: 'public',
    RAZORPAY_ENABLED: 'true',
  });
  assert.deepEqual((await app.inject('/config')).json(), { razorpay: false });
  assert.equal((await checkout('a')).statusCode, 503);
  assert.equal((await post('/webhooks/shopify', {})).statusCode, 503);
  assert.equal((await app.inject('/admin/orders')).statusCode, 404);
  assert.equal((await product()).statusCode, 200);
  assert.equal(apis.calls[0].headers.get('X-Shopify-Storefront-Access-Token'), 'public');
});

test('the switch turns Razorpay off while the keys stay in place', async () => {
  await start({ ...ALL_KEYS, RAZORPAY_ENABLED: 'false' });
  assert.deepEqual((await app.inject('/config')).json(), { razorpay: false });
  assert.equal((await checkout('a')).statusCode, 503);
});

test('the catalogue asks Shopify once, also for shoppers who arrive together', async () => {
  await Promise.all([product(), product(), product()]);
  const again = await product({ stockCounts: false, handle: 'shoe' });
  assert.equal(again.headers['x-cache'], 'hit');
  assert.equal(again.json().data.product.id, PRODUCT);
  assert.equal(apis.calls.length, 1);
});

test('only the app’s catalogue queries are accepted, for at most 50 products', async () => {
  assert.equal((await post('/catalogue/Cart', { id: 'x' })).statusCode, 404);
  assert.equal((await post('/catalogue/CartCreate', {})).statusCode, 404);
  assert.equal((await post('/catalogue/CollectionProducts', { first: 51 })).statusCode, 400);
  assert.equal(apis.calls.length, 0);
});

test('behind Cloud Run the shopper’s own address goes to Shopify, not a made-up one', async () => {
  await start({ ...ALL_KEYS, K_SERVICE: 'server' });
  await post('/catalogue/Product', { handle: 'x' }, { 'x-forwarded-for': '1.1.1.1, 49.36.1.2' });
  const { headers } = apis.calls[0];
  assert.equal(headers.get('Shopify-Storefront-Buyer-IP'), '49.36.1.2');
  assert.equal(headers.get('Shopify-Storefront-Private-Token'), 'private');
});

test('when Shopify says slow down, it tries four times and then shows the old answer', async () => {
  await product();
  apis.storefrontStatus = 430;
  const signature = sign('client-secret', 'base64', { id: 1 });
  await post('/webhooks/shopify', { id: 1 }, shopifyHeaders('products/update', signature));
  const answer = await product();
  assert.equal(answer.headers['x-cache'], 'stale');
  assert.equal(apis.calls.length, 1 + 4);
  assert.equal((await product({ handle: 'never-seen' })).statusCode, 503);
});

test('a paid checkout creates exactly one Shopify order, however often the app asks', async () => {
  const started = (await checkout('a')).json();
  assert.equal(started.amount, 59900);
  assert.equal(started.keyId, 'rzp_test_1');
  assert.equal(started.couponCode, 'TENOFF');
  assert.ok(!JSON.stringify(started).includes('secret'));

  apis.payments[started.orderId] = [{ id: 'pay_1', status: 'captured' }];
  const expected = { status: 'confirmed', orderName: '#1001' };
  assert.deepEqual(
    await Promise.all([result(started.orderId), result(started.orderId)]),
    [expected, expected]
  );
  assert.deepEqual(await result(started.orderId), expected);
  assert.equal(apis.count('/1cc/shopify/complete'), 1);
  assert.equal(apis.count('/admin/oauth/access_token'), 1);
});

test('an order Razorpay already created is not created again', async () => {
  const { orderId } = (await checkout('a')).json();
  apis.payments[orderId] = [{ id: 'pay_1', status: 'captured' }];
  apis.notes[orderId].shopify_order_id = '901';
  assert.equal((await result(orderId)).status, 'confirmed');
  assert.equal(apis.count('/1cc/shopify/complete'), 0);
});

test('a payment whose order fails stays "paid" until the order exists', async () => {
  const { orderId } = (await checkout('a')).json();
  apis.payments[orderId] = [{ id: 'pay_1', status: 'captured' }];
  apis.completeStatus = 500;
  assert.deepEqual(await result(orderId), { status: 'paid' });
  apis.completeStatus = 200;
  apis.adminHasOrder = false;
  assert.deepEqual(await result(orderId), { status: 'paid' });
  apis.adminHasOrder = true;
  assert.equal((await result(orderId)).status, 'confirmed');
});

test('cash on delivery counts as ordered, an undecided payment does not', async () => {
  const { orderId } = (await checkout('a')).json();
  assert.equal((await result(orderId)).status, 'unpaid');
  apis.payments[orderId] = [{ id: 'pay_1', status: 'created', method: 'upi' }];
  assert.equal((await result(orderId)).status, 'in_progress');
  apis.payments[orderId] = [{ id: 'pay_1', status: 'pending', method: 'cod' }];
  assert.equal((await result(orderId)).status, 'confirmed');
});

test('payments for the website are left alone', async () => {
  apis.payments.order_website = [{ id: 'pay_9', status: 'captured' }];
  assert.equal((await result('order_website')).status, 'unpaid');
  assert.equal(apis.count('/1cc/shopify/complete'), 0);
});

test('two shoppers cannot both pay for the last one', async () => {
  apis.stock = 1;
  const answers = await Promise.all([checkout('a'), checkout('b')]);
  assert.deepEqual(answers.map(({ statusCode }) => statusCode).sort(), [200, 409]);
  const winner = answers.find(({ statusCode }) => statusCode === 200)!.json();
  const loser = answers.find(({ statusCode }) => statusCode === 409)!.json();
  assert.equal(loser.error, 'sold_out');
  assert.equal((await checkout('c')).statusCode, 409);

  // The first one closes the payment screen without paying.
  await result(winner.orderId, true);
  assert.equal((await checkout('c')).statusCode, 200);
});

test('stock stays held while a payment may still go through', async () => {
  apis.stock = 1;
  const { orderId } = (await checkout('a')).json();
  apis.payments[orderId] = [{ id: 'pay_1', status: 'created' }];
  await result(orderId, true);
  assert.equal((await checkout('b')).statusCode, 409);
});

test('when Razorpay is down the app hears it, and nothing stays held', async () => {
  apis.stock = 1;
  apis.magicStatus = 401;
  const answer = await checkout('a');
  assert.equal(answer.statusCode, 502);
  assert.ok(!answer.body.includes('Refused'));
  apis.magicStatus = 200;
  assert.equal((await checkout('b')).statusCode, 200);
});

function sign(secret: string, encoding: 'base64' | 'hex', payload: object) {
  return createHmac('sha256', secret).update(JSON.stringify(payload)).digest(encoding);
}

const shopifyHeaders = (topic: string, signature: string) => ({
  'x-shopify-topic': topic,
  'x-shopify-hmac-sha256': signature,
  'x-shopify-webhook-id': topic + signature,
});

test('a stock webhook refreshes that product, but only with a valid signature', async () => {
  await product();
  const payload = { inventory_item_id: 5, available: 0 };
  const headers = (signature: string) => shopifyHeaders('inventory_levels/update', signature);
  assert.equal((await post('/webhooks/shopify', payload, headers('wrong'))).statusCode, 401);
  await pause();
  assert.equal((await product()).headers['x-cache'], 'hit');

  const signature = sign('client-secret', 'base64', payload);
  assert.equal((await post('/webhooks/shopify', payload, headers(signature))).statusCode, 200);
  await pause();
  assert.equal((await product()).headers['x-cache'], 'miss');
});

test('an order webhook confirms an order when the Admin API cannot', async () => {
  const { orderId } = (await checkout('a')).json();
  apis.payments[orderId] = [{ id: 'pay_1', status: 'captured' }];
  apis.adminHasOrder = false;
  assert.equal((await result(orderId)).status, 'paid');
  const payload = { id: 900, line_items: [{ product_id: 1 }] };
  const signature = sign('client-secret', 'base64', payload);
  await post('/webhooks/shopify', payload, shopifyHeaders('orders/create', signature));
  assert.equal((await result(orderId)).status, 'confirmed');
  const [order] = (
    await app.inject({ url: '/admin/orders', headers: { authorization: 'Bearer operator' } })
  ).json();
  assert.equal(order.confirmedBy, 'webhook');
  assert.equal(order.webhookReceived, true);
});

test('Razorpay webhooks need a valid signature', async () => {
  const payload = { payload: { payment: { entity: { order_id: 'order_1' } } } };
  const send = (signature: string) =>
    post('/webhooks/razorpay', payload, { 'x-razorpay-signature': signature });
  assert.equal((await send('wrong')).statusCode, 401);
  assert.equal((await send(sign('hook-secret', 'hex', payload))).statusCode, 200);
});

test('a shopper who paid and lost the connection still gets the order', async (t) => {
  const { orderId } = (await checkout('a')).json();
  apis.payments[orderId] = [{ id: 'pay_1', status: 'captured' }];
  await app.close();
  // Again, with a clock that can be moved.
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  app = await buildApp(testConfig());
  const second = (await checkout('a')).json();
  apis.payments[second.orderId] = [{ id: 'pay_2', status: 'captured' }];
  t.mock.timers.tick(45_000);
  await pause();
  assert.equal(apis.count('/1cc/shopify/complete'), 0);
  t.mock.timers.tick(30_000);
  await pause();
  assert.equal(apis.count('/1cc/shopify/complete'), 1);
});

test('stock can only be written with the key, and only for test variants', async () => {
  const write = (variantId: string, key: string) =>
    post('/admin/stock', { variantId, quantity: 1 }, { authorization: `Bearer ${key}` });
  assert.equal((await write(VARIANT, 'guess')).statusCode, 401);
  assert.equal((await write('gid://shopify/ProductVariant/12', 'operator')).statusCode, 403);
  assert.deepEqual((await write(VARIANT, 'operator')).json(), {
    variantId: VARIANT,
    before: 5,
    after: 1,
  });
  assert.equal(apis.count('changeFromQuantity'), 1);
});
