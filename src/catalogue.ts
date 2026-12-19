import { LRUCache } from 'lru-cache';

import * as appQueries from '../../src/services/shopify/queries.ts';
import type { Storefront } from './shopify/storefront.ts';

const FRESH_FOR_MS = 60_000;

/** After Shopify failed, show the old answer this long before asking again. */
const PAUSE_AFTER_FAILURE_MS = 10_000;

const MAX_ENTRIES = 5000;
const MAX_CHARACTERS = 100_000_000;

/**
 * The app's own queries by name. The server sends nothing else to Shopify, so its token cannot be
 * used for other requests. Carts change all the time and belong to one shopper: never cached.
 */
const DOCUMENTS = new Map(
  Object.values<unknown>(appQueries).flatMap((document): [string, string][] => {
    if (typeof document !== 'string' || document === appQueries.CART_QUERY) return [];
    const name = /^\s*(?:#graphql\s+)?query (\w+)/.exec(document)?.[1];
    return name ? [[name, document]] : [];
  })
);

export const isCatalogueQuery = (name: string) => DOCUMENTS.has(name);

type Entry = { body: string; productIds: Set<string>; freshUntil: number };
export type CatalogueAnswer = { body: string; source: 'hit' | 'miss' | 'stale' };

const PRODUCT_ID = /gid:\/\/shopify\/Product\/\d+/g;

/** The same variables in another order must find the same entry. */
const keyOf = (name: string, variables: Record<string, unknown>) =>
  JSON.stringify([name, Object.entries(variables).sort(([a], [b]) => (a < b ? -1 : 1))]);

/** Answers to the app's catalogue queries, kept for a minute and shared by all shoppers. */
export class Catalogue {
  #storefront: Storefront;
  #entries = new LRUCache<string, Entry>({
    max: MAX_ENTRIES,
    maxSize: MAX_CHARACTERS,
    sizeCalculation: ({ body }) => body.length + 1,
  });
  #loading = new Map<string, Promise<Entry>>();
  /** Goes up whenever something in the store changed. */
  #changes = 0;

  constructor(storefront: Storefront) {
    this.#storefront = storefront;
  }

  /** Throws an ApiError when Shopify fails and there is no earlier answer to show. */
  async read(
    name: string,
    variables: Record<string, unknown>,
    shopperIp: string
  ): Promise<CatalogueAnswer> {
    const key = keyOf(name, variables);
    const known = this.#entries.get(key);
    if (known && known.freshUntil > Date.now()) return { body: known.body, source: 'hit' };
    try {
      // Many shoppers asking at the same moment become one request to Shopify.
      let loading = this.#loading.get(key);
      if (!loading) {
        const started = this.#load(key, name, variables, shopperIp).finally(() => {
          if (this.#loading.get(key) === started) this.#loading.delete(key);
        });
        loading = started;
        this.#loading.set(key, loading);
      }
      return { body: (await loading).body, source: 'miss' };
    } catch (error) {
      if (!known) throw error;
      known.freshUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
      return { body: known.body, source: 'stale' };
    }
  }

  async #load(key: string, name: string, variables: object, shopperIp: string) {
    const changesBefore = this.#changes;
    const data = await this.#storefront(DOCUMENTS.get(name) ?? '', variables, shopperIp);
    const body = JSON.stringify({ data });
    const entry = {
      body,
      productIds: new Set(body.match(PRODUCT_ID)),
      // Stock that changed while this was on its way may not be in it yet.
      freshUntil: changesBefore === this.#changes ? Date.now() + FRESH_FOR_MS : 0,
    };
    this.#entries.set(key, entry);
    return entry;
  }

  /** Asks Shopify again for everything that shows one of these products, or for everything. */
  forget(productIds?: string[]) {
    this.#changes += 1;
    this.#loading.clear();
    for (const entry of this.#entries.values()) {
      if (!productIds || productIds.some((id) => entry.productIds.has(id))) entry.freshUntil = 0;
    }
  }
}
