import { createAdminApiClient } from '@shopify/admin-api-client';

import { ApiError, fetchWithin, withBackoff } from '../api-error.ts';
import type { Config } from '../config.ts';
import { dataFrom } from './answer.ts';

/** Get a new token this long before the old one ends. */
const RENEW_EARLY_MS = 5 * 60_000;

type Token = { value: string; renewAt: number };

/** Sends a request to the Admin API, with a token this renews by itself. */
export function createAdmin(config: Config) {
  const fetchApi = fetchWithin(10_000);
  let token: Promise<Token> | undefined;

  /** The client credentials grant. These tokens last 24 hours and never show in Shopify admin. */
  async function requestToken(): Promise<Token> {
    if (!config.adminApp) throw new ApiError('The Admin API keys are not set.');
    const response = await fetchApi(`https://${config.storeDomain}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: config.adminApp.id,
        client_secret: config.adminApp.secret,
      }),
    });
    if (!response.ok) throw new ApiError('Shopify refused the Admin API keys.', response.status);
    const { access_token, expires_in } = (await response.json()) as {
      access_token: string;
      expires_in: number;
    };
    return { value: access_token, renewAt: Date.now() + expires_in * 1000 - RENEW_EARLY_MS };
  }

  async function currentToken() {
    const known = await token;
    if (known && known.renewAt > Date.now()) return known.value;
    // Requests that arrive together share one new token.
    const renewing = requestToken();
    token = renewing;
    renewing.catch(() => {
      if (token === renewing) token = undefined;
    });
    return (await renewing).value;
  }

  async function requestOnce<Data>(document: string, variables: object) {
    const client = createAdminApiClient({
      storeDomain: config.storeDomain,
      apiVersion: config.apiVersion,
      accessToken: await currentToken(),
      customFetchApi: fetchApi,
    });
    return dataFrom<Data>(await client.request(document, { variables }));
  }

  return <Data>(document: string, variables: object = {}) =>
    withBackoff(config.backoffMs, async () => {
      try {
        return await requestOnce<Data>(document, variables);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 401)) throw error;
        // The token was withdrawn early, e.g. because the app's permissions changed.
        token = undefined;
        return requestOnce<Data>(document, variables);
      }
    });
}

export type Admin = ReturnType<typeof createAdmin>;
