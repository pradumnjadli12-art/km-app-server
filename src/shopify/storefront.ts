import { createStorefrontApiClient } from '@shopify/storefront-api-client';

import { fetchWithin, withBackoff } from '../api-error.ts';
import type { Config } from '../config.ts';
import { dataFrom } from './answer.ts';

const PRIVATE_ADDRESS = /^(::1$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:|f[cd])/i;

/** Sends a request to the Storefront API on behalf of the shopper with the given IP address. */
export function createStorefront(config: Config) {
  const client = createStorefrontApiClient({
    storeDomain: config.storeDomain,
    apiVersion: config.apiVersion,
    customFetchApi: fetchWithin(10_000),
    ...(config.privateToken
      ? { privateAccessToken: config.privateToken }
      : { publicAccessToken: config.publicToken ?? '' }),
  });

  return <Data>(document: string, variables: object, shopperIp: string) => {
    // Without it, Shopify sees one address doing all the traffic and slows it down.
    const headers: Record<string, string> = PRIVATE_ADDRESS.test(shopperIp)
      ? {}
      : { 'Shopify-Storefront-Buyer-IP': shopperIp };
    return withBackoff(config.backoffMs, async () =>
      dataFrom<Data>(await client.request(document, { variables, headers }))
    );
  };
}

export type Storefront = ReturnType<typeof createStorefront>;
