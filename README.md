# Kicks Machine server

Sits between the app and Shopify. It keeps catalogue answers for 60 seconds, starts and confirms Razorpay payments, and checks that every paid checkout became a Shopify order. Node 24 runs the TypeScript directly, so there is no build step.

Without it the app still works: it asks Shopify directly and uses Shopify's checkout.

## Run it

1. `cd server && npm install`
2. Copy `.env.example` to `.env` and fill in what you have. Values starting with `demo_` count as not set, and the log says at startup what is still off.
3. `npm run dev`
4. In the app's own `.env`, set `EXPO_PUBLIC_SERVER_URL` (`http://10.0.2.2:8080` from an Android emulator) and restart with `npx expo start --clear`.

`npm test` runs the tests against stand-ins for Shopify and Razorpay. `npm run typecheck` checks the types.

## Adding the keys

| Setting | Where it comes from | What it turns on |
| --- | --- | --- |
| `SHOPIFY_STOREFRONT_PRIVATE_TOKEN` | Headless channel, Storefront API of "KM Demo App" | Catalogue requests as a server. Until then the public token is used |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | Dev Dashboard, the app's settings | Order checks, stock, Shopify webhooks |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Razorpay Dashboard, API keys. Test pair first | Razorpay payments |
| `RAZORPAY_WEBHOOK_SECRET` | You choose it when adding the webhook | Razorpay webhooks |
| `RAZORPAY_ENABLED=true` | The switch | Razorpay as the main checkout. Needs both the Razorpay and the Shopify app keys |
| `SERVER_ADMIN_KEY` | You choose a long random value | The `/admin` routes |

In order:

1. **Shopify app.** Create it in the Dev Dashboard, in the same organization as the store, with the scopes `read_orders`, `read_products`, `read_inventory` and `write_inventory`, and install it on the store. Reading orders also needs access to protected customer data. The server asks for its own tokens, which last 24 hours, so none shows in the admin.
2. **Shopify webhooks.** Deploy, set `PUBLIC_URL`, and run `npm run webhooks` once.
3. **Razorpay.** Ask the account manager to enable Magic Checkout for the "KM Demo App" storefront and to link the store. Until then its API answers "Authorization Failed" and shoppers get Shopify's checkout.
4. **Razorpay webhook.** Add `<PUBLIC_URL>/webhooks/razorpay` in the Razorpay Dashboard with the events `payment.captured` and `order.paid`.
5. Set `RAZORPAY_ENABLED=true`. The app's Debug screen then shows "Checkout: Razorpay" within a minute.

## Routes

| Route | For |
| --- | --- |
| `POST /catalogue/:name` | The app's catalogue queries, by name. Nothing else is sent to Shopify |
| `GET /config` | Whether Razorpay is on |
| `POST /checkout/razorpay` | Checks and holds stock, and creates the Razorpay order |
| `POST /checkout/razorpay/result` | What became of a payment; creates the Shopify order if it was paid |
| `POST /webhooks/shopify`, `POST /webhooks/razorpay` | Signed webhooks |
| `GET /health` | Whether the server runs |
| `GET /admin/orders` | Recent Razorpay checkouts and whether their Shopify order was confirmed |
| `POST /admin/stock` | `{ "variantId", "quantity" }`: sets test stock, only for `TEST_STOCK_VARIANT_IDS` |

The `/admin` routes need the header `Authorization: Bearer <SERVER_ADMIN_KEY>`.

## How an order is made certain

- The app never decides whether something was paid. Whatever the payment screen says, the server asks Razorpay.
- It creates the Shopify order only if Razorpay has not done so already, then looks it up in the Admin API. A matching `orders/create` webhook also counts.
- It looks again after 1, 3, 10 and 30 minutes, 2 hours and 12 hours, for shoppers who paid and lost their connection.
- The log line `PAID WITHOUT SHOPIFY ORDER` means someone has to act: create the order by hand or refund it. The server never refunds by itself. Put a Cloud Logging alert on it.

## The last unit

Every variant needs "Track quantity" on and "Continue selling when out of stock" off. While a shopper pays with Razorpay, the server holds their items for 12 minutes, so a second Razorpay shopper cannot pay for them. The hold is the server's own: someone on the website or in Shopify's checkout can still buy that last unit meanwhile. Then the Razorpay payment ends up without an order, and in the log line above.

## Deploy to Cloud Run

From the repository root, because the server shares the app's queries:

```bash
docker build -f server/Dockerfile -t asia-south1-docker.pkg.dev/PROJECT/REPOSITORY/server .
docker push asia-south1-docker.pkg.dev/PROJECT/REPOSITORY/server
gcloud run deploy kicks-machine-server --region asia-south1 --allow-unauthenticated \
  --image asia-south1-docker.pkg.dev/PROJECT/REPOSITORY/server \
  --min-instances 1 --max-instances 1 --no-cpu-throttling
```

Keep the secrets in Secret Manager and pass them with `--set-secrets`. **Exactly one instance**: stock holds and recent payments are kept in memory, and the order checks run between requests. More instances first need a shared store such as Redis.
