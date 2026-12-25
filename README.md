# ada-pay-widget

One-time ADA payments for digital goods on the **Cardano Preprod testnet**: a `<ada-pay-widget>` custom element, a TypeScript server SDK and on-chain verification through Koios.

[Live demo](https://rosaasen.github.io/ada-pay-widget) (static, simulated, no backend)

![The widget in the static demo](docs/preview.png)

Testnet only. The code rejects mainnet addresses and mainnet Koios, and the receipt is not a valid sales document.

## What it does

- Prices are set in NOK on the server and converted to lovelace at a live NOK/ADA rate (CoinGecko, or Kraken with ECB reference rates).
- The buyer pays with a CIP-30 wallet, or manually with a CIP-13 link or QR code.
- The server verifies the payment on chain through Koios (not Blockfrost) and requires 3 confirmations.
- Orders and used transaction hashes are stored in SQLite (`node:sqlite`).
- A paid order gets a receipt with a SHA-256 hash, checked against the seller's register.
- Order events are delivered as HMAC-SHA256 signed webhooks.
- Under-, over-, late, unreferenced and duplicate payments go to manual review. They are never approved automatically.

The widget UI, API error messages and code comments are in Norwegian.

## Quick start

Requires Node 24.

```bash
npm ci
npm start   # builds and runs the demo on http://127.0.0.1:8796
```

Without configuration the demo uses a random address that nobody holds a key for, and a "simulate" button replaces the payment. For a real test payment, set your own Preprod address and get tADA from the [faucet](https://docs.cardano.org/cardano-testnets/tools/faucet):

```bash
RECIPIENT_ADDRESS=addr_test1... npm start
```

### Environment

| Variable | Purpose |
|---|---|
| `RECIPIENT_ADDRESS` | Preprod address that receives payments. Required when `DEMO_MODE=0`. |
| `WEBHOOK_URL`, `WEBHOOK_SECRET` | Delivery target and HMAC key (at least 16 characters). Required when `DEMO_MODE=0`. |
| `DEMO_MODE` | `0` disables the demo page and simulation. |
| `MANUAL_REVIEW_TOKEN` | Bearer token for the manual review API outside demo mode. |
| `ALLOWED_ORIGINS` | Comma-separated shop origins allowed by CORS. |
| `KOIOS_URL`, `KOIOS_API_TOKEN` | Optional Koios settings. |
| `DB_PATH`, `PORT`, `HOST` | Database file and listen address. |

The demo does not load `.env` files by itself. Export the variables or use `node --env-file`.

## Embed

```html
<script src="https://pay.example.com/ada-pay-widget.js"></script>
<ada-pay-widget product-id="pdf-guide"></ada-pay-widget>
```

Attributes: `product-id` (required), `api-base` (default: the script origin), `poll-ms` (default 4000), `wallet-warning`, `simulate-url` (demo only). The `adapay:paid` DOM event is for the UI only; **deliver goods on the webhook**.

## Server SDK

The package is not published to npm. Run `npm run build` and install it from a local path.

```ts
import { createServer } from "node:http";
import { AdaPay, cachedRate, createAdaPayHandler, KoiosVerifier, SqliteStore } from "@rosasen/ada-pay";

const pay = new AdaPay({
  products: [{ id: "pdf-guide", name: "PDF guide", amountNok: 99 }],
  store: new SqliteStore("data/orders.db"),
  verifier: new KoiosVerifier({ apiToken: process.env.KOIOS_API_TOKEN }),
  rates: cachedRate(),
  recipientAddress: process.env.RECIPIENT_ADDRESS!,
  webhook: { url: process.env.WEBHOOK_URL!, secret: process.env.WEBHOOK_SECRET! },
});
const api = createAdaPayHandler(pay, { allowedOrigins: ["https://shop.example.com"] });
createServer(async (req, res) => { if (!(await api(req, res))) res.writeHead(404).end(); }).listen(8796, "127.0.0.1");
pay.start(); // checks open orders and sends webhooks
```

## CIP-30 payment

1. `enable()` and require `getNetworkId() === 0`, checked again before signing and before submitting. Mainnet is blocked.
2. Read UTxOs, change address and current protocol parameters.
3. Build a transaction with the exact order amount, change back to the buyer, the order reference `AP-…` in metadata label **674** and a TTL equal to the order deadline.
4. `signTx`, then `submitTx`. The order becomes `paid` only after the server sees it on chain.

The `web+cardano:` link and QR code carry address and amount only. If the buyer does not add the reference to the transaction message, the payment goes to manual review.

## Refunds

The server never holds keys or moves funds. For a case in manual review, the seller reserves a refund (`refund/prepare`), signs it with their own CIP-30 wallet (reference `AP-REFUND-…` in label 674) and registers the hash. Each incoming payment can be refunded once. The refund is completed when the server finds it on chain.

## API

| Call | Result |
|---|---|
| `POST /api/orders` `{"productId"}` | New order, priced from the server catalogue |
| `GET /api/orders/:id`, `/status` | Order; `/status` checks the chain first |
| `GET /api/orders/:id/receipt`, `/receipt.html` | Receipt |
| `POST /api/orders/:id/claim` `{"txHash"}` | Buyer reports a transaction; opens a review case |
| `GET /api/protocol-params` | Fee parameters for CIP-30 |
| `GET /api/manual-review` | Cases, decisions and refunds (seller token) |
| `POST /api/manual-review/:id/approve`, `/reject` `{"reviewer","note"}` | Seller decision |
| `POST /api/manual-review/:id/refund/prepare`, `confirm`, `cancel` | Refund flow |
| `POST /api/receipts/verify` | Receipt check |

The order ID is a random 128-bit capability. Do not log it publicly.

## Tests and what is verified

| Command | Covers |
|---|---|
| `npm run test:unit` | Logic with invented transactions and a mock wallet |
| `npm run test:e2e` | Chrome with an injected `window.cardano`, without external network; set `CHROME_PATH` if Chrome is elsewhere |
| `npm run test:preprod` | Read-only calls to Koios Preprod and the rate sources (needs network) |
| `npm test` | Type check, build and all three |

The end-to-end tests are offline. `test/e2e/offline.ts` starts the demo with a fake Koios on 127.0.0.1 and a fixed test rate, and Chrome resolves loopback names only. `test/e2e/net-guard.ts` blocks external connections from Node and fails the run on any attempt. Real Koios and rate sources are covered by `test:preprod`.

Not yet verified on Preprod: that the chain accepts a transaction built by the widget, a payment or refund of our own, and any real wallet. Treat those paths as tested against mocks only.

Before production use you also need HTTPS behind a reverse proxy, rate limiting at the proxy, database backups, alerting on failed webhooks, and your own review of accounting, VAT and rate-provider terms.

## Widget attributes

`product-id` (required), `api-base`, `theme="dark"` and `button-label` (text on the CIP-30 wallet button). The widget emits `adapay:<status>` events such as `adapay:paid`; use them for UI only and deliver goods from the webhook. The static demo page has a copy-paste embed builder.

## Static demo

`docs/` is served by GitHub Pages (branch `main`, folder `/docs`). It mocks the API in the browser. After changing the widget, run `npm run build:docs` and commit `docs/ada-pay-widget.js`.

## Paid setup and integration

ROSÅSEN AS offers paid work on top of this project: storefront integration, escrow and receipt setup, and mainnet adaptation (not included here). Open a [GitHub issue](https://github.com/rosaasen/ada-pay-widget/issues) or contact [@rosaasen](https://github.com/rosaasen).

## License

[MIT](LICENSE), Copyright (c) 2026 ROSÅSEN AS.

## Merchant Starter Kit (Preprod Testnet)

Want the packaged starter kit with HMAC-SHA256 webhook receiver, embed snippet, offline E2E suite, and Preprod-to-Mainnet guide? [Buy ADA Pay Merchant Kit v1 ($19 via Stripe)](https://buy.stripe.com/cNi6oGb7E0Ql4u9elq77O09). *Cardano Preprod (testnet) starter kit. Mainnet is not supported.*
