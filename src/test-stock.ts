import { randomUUID } from 'node:crypto';

import type { Admin } from './shopify/admin.ts';
import { SET_STOCK_MUTATION, VARIANT_LEVEL_QUERY } from './shopify/documents.ts';

type Level = { location: { id: string }; quantities: { quantity: number }[] };

/** Sets how many of a variant are available, to try out e.g. selling the last one. */
export async function setTestStock(admin: Admin, variantId: string, quantity: number) {
  const { productVariant } = await admin<{
    productVariant: { inventoryItem: { id: string; inventoryLevels: { nodes: Level[] } } } | null;
  }>(VARIANT_LEVEL_QUERY, { id: variantId });
  const item = productVariant?.inventoryItem;
  const levels = item?.inventoryLevels.nodes ?? [];
  // With stock in several places, setting one of them would not give the asked total.
  if (!item || levels.length !== 1) {
    throw new Error('The variant must be stocked at exactly one location.');
  }
  const before = levels[0].quantities[0]?.quantity ?? 0;
  const { inventorySetQuantities } = await admin<{
    inventorySetQuantities: { userErrors: { message: string }[] };
  }>(SET_STOCK_MUTATION, {
    key: randomUUID(),
    input: {
      name: 'available',
      reason: 'correction',
      quantities: [
        {
          inventoryItemId: item.id,
          locationId: levels[0].location.id,
          quantity,
          // Refused when something was sold in the meantime.
          changeFromQuantity: before,
        },
      ],
    },
  });
  const problem = inventorySetQuantities.userErrors[0];
  if (problem) throw new Error(problem.message);
  return { variantId, before, after: quantity };
}
