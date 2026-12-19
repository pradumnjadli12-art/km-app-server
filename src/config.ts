/**
 * Settings from the environment. A secret that is missing, or still has the `demo_` placeholder
 * from .env.example, counts as not set: what needs it stays off and the rest keeps working.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const read = (name: string) => {
    const value = env[name]?.trim();
    return value && !value.startsWith('demo_') ? value : undefined;
  };
  const pair = (first: string, second: string) => {
    const [id, secret] = [read(first), read(second)];
    return id && secret ? { id, secret } : undefined;
  };

  const storeDomain = read('SHOPIFY_STORE_DOMAIN');
  const privateToken = read('SHOPIFY_STOREFRONT_PRIVATE_TOKEN');
  const publicToken = read('SHOPIFY_STOREFRONT_PUBLIC_TOKEN');
  if (!storeDomain || !(privateToken || publicToken)) {
    throw new Error(
      'Set SHOPIFY_STORE_DOMAIN and a Storefront token. Copy server/.env.example to server/.env.'
    );
  }

  const adminApp = pair('SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET');
  const razorpay = pair('RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET');
  return {
    port: Number(env.PORT) || 8080,
    /** Cloud Run puts one proxy in front, which adds the shopper's address. */
    proxyHops: env.K_SERVICE ? 1 : 0,
    publicUrl: read('PUBLIC_URL'),
    storeDomain,
    apiVersion: read('SHOPIFY_API_VERSION') ?? '2026-10',
    privateToken,
    publicToken,
    adminApp,
    razorpay,
    razorpayWebhookSecret: read('RAZORPAY_WEBHOOK_SECRET'),
    /** Without the Admin API nothing could check stock or that the order arrived, so both are needed. */
    isRazorpayOn: env.RAZORPAY_ENABLED === 'true' && Boolean(razorpay && adminApp),
    /** Opens the /admin routes. They do not exist without it. */
    adminKey: read('SERVER_ADMIN_KEY'),
    /** The only variants whose stock a test may change. */
    testStockVariantIds: (read('TEST_STOCK_VARIANT_IDS') ?? '').split(',').filter(Boolean),
    /** How long to wait before each new try when an API says "slow down". */
    backoffMs: [1000, 2000, 4000],
  };
}

export type Config = ReturnType<typeof loadConfig>;

/** What is off, and which settings would turn it on. Names only, never values. */
export function missingSettings(config: Config) {
  return [
    !config.privateToken && 'SHOPIFY_STOREFRONT_PRIVATE_TOKEN (using the public token instead)',
    !config.adminApp && 'SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET (Admin API, Shopify webhooks)',
    !config.razorpay && 'RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (main checkout)',
    !config.razorpayWebhookSecret && 'RAZORPAY_WEBHOOK_SECRET (Razorpay webhooks)',
    !config.isRazorpayOn && 'RAZORPAY_ENABLED=true, with the Razorpay and Admin API keys',
    !config.adminKey && 'SERVER_ADMIN_KEY (order report and test stock writes)',
  ].filter((name) => name !== false);
}
