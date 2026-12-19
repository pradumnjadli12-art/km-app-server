/** Requests only the server makes. The catalogue ones are shared with the app; see catalogue.ts. */

export const CHECKOUT_CART_QUERY = `#graphql
  query CheckoutCart($id: ID!) @inContext(country: IN) {
    cart(id: $id) {
      id
      note
      attributes {
        key
        value
      }
      discountCodes {
        code
        applicable
      }
      lines(first: 100) {
        nodes {
          quantity
          attributes {
            key
            value
          }
          merchandise {
            ... on ProductVariant {
              id
              availableForSale
              product {
                id
              }
            }
          }
        }
      }
    }
  }
`;

type Attribute = { key: string; value?: string | null };

export type CheckoutCart = {
  id: string;
  note: string | null;
  attributes: Attribute[];
  discountCodes: { code: string; applicable: boolean }[];
  lines: {
    nodes: {
      quantity: number;
      attributes: Attribute[];
      merchandise: { id: string; availableForSale: boolean; product: { id: string } };
    }[];
  };
};

export const VARIANT_STOCK_QUERY = `#graphql
  query VariantStock($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        sellableOnlineQuantity
        inventoryPolicy
        inventoryItem {
          tracked
        }
      }
    }
  }
`;

export type VariantStock = {
  id: string;
  sellableOnlineQuantity: number;
  inventoryPolicy: 'CONTINUE' | 'DENY';
  inventoryItem: { tracked: boolean };
};

export const ORDER_QUERY = `#graphql
  query OrderCheck($id: ID!) {
    order(id: $id) {
      id
      name
      cancelledAt
    }
  }
`;

export const INVENTORY_ITEM_PRODUCT_QUERY = `#graphql
  query InventoryItemProduct($id: ID!) {
    inventoryItem(id: $id) {
      variants(first: 10) {
        nodes {
          product {
            id
          }
        }
      }
    }
  }
`;

export const VARIANT_LEVEL_QUERY = `#graphql
  query VariantLevel($id: ID!) {
    productVariant(id: $id) {
      inventoryItem {
        id
        inventoryLevels(first: 10) {
          nodes {
            location {
              id
            }
            quantities(names: ["available"]) {
              quantity
            }
          }
        }
      }
    }
  }
`;

export const SET_STOCK_MUTATION = `#graphql
  mutation SetStock($input: InventorySetQuantitiesInput!, $key: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $key) {
      userErrors {
        message
      }
    }
  }
`;

export const WEBHOOKS_QUERY = `#graphql
  query Webhooks {
    webhookSubscriptions(first: 100) {
      nodes {
        topic
        uri
      }
    }
  }
`;

export const WEBHOOK_CREATE_MUTATION = `#graphql
  mutation WebhookCreate($topic: WebhookSubscriptionTopic!, $uri: String!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $uri }) {
      userErrors {
        message
      }
    }
  }
`;
