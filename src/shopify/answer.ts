import type { ClientResponse } from '@shopify/storefront-api-client';

import { ApiError } from '../api-error.ts';

/** The data in an answer from one of Shopify's clients. Throws an ApiError when there is none. */
export function dataFrom<Data>({ data, errors }: ClientResponse<Data>): Data {
  if (data && !errors) return data;
  const first = errors?.graphQLErrors?.[0];
  const isThrottled = first?.extensions?.code === 'THROTTLED';
  throw new ApiError(
    first?.message ?? errors?.message ?? 'Shopify sent no data.',
    isThrottled ? 429 : errors?.networkStatusCode
  );
}
