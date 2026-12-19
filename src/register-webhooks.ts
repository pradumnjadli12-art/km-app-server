import { loadConfig } from './config.ts';
import { createAdmin } from './shopify/admin.ts';
import { WEBHOOK_CREATE_MUTATION, WEBHOOKS_QUERY } from './shopify/documents.ts';
import { SHOPIFY_TOPICS, SHOPIFY_WEBHOOK_PATH } from './webhooks.ts';

/** Asks Shopify to report orders, stock and product changes to this server. Safe to run again. */
const config = loadConfig();
if (!config.publicUrl || !config.adminApp) {
  throw new Error('Set PUBLIC_URL, SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET first.');
}
const uri = new URL(SHOPIFY_WEBHOOK_PATH, config.publicUrl).href;
const admin = createAdmin(config);

const { webhookSubscriptions } = await admin<{
  webhookSubscriptions: { nodes: { topic: string; uri: string }[] };
}>(WEBHOOKS_QUERY);

for (const topic of SHOPIFY_TOPICS) {
  if (webhookSubscriptions.nodes.some((known) => known.topic === topic && known.uri === uri)) {
    console.log(`${topic}: already set up`);
    continue;
  }
  const { webhookSubscriptionCreate } = await admin<{
    webhookSubscriptionCreate: { userErrors: { message: string }[] };
  }>(WEBHOOK_CREATE_MUTATION, { topic, uri });
  const problem = webhookSubscriptionCreate.userErrors[0];
  console.log(`${topic}: ${problem ? `failed, ${problem.message}` : 'set up'}`);
  if (problem) process.exitCode = 1;
}
