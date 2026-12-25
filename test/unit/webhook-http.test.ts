import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createAdaPayHandler, signWebhookPayload, verifyWebhookSignature } from "../../src/sdk/index.js";
import { receiver, SECRET, setup } from "../helpers.js";

test("signatur: gyldig, feil, tuklet og utenfor replay-vinduet", () => {
  const now = 1_800_000_000_000, ts = now / 1000, body = '{"a":1}';
  const signature = signWebhookPayload(SECRET, body, ts);
  assert.match(signature, /^sha256=[0-9a-f]{64}$/);
  const base = { secret: SECRET, body, signature, timestamp: String(ts), now };
  assert.ok(verifyWebhookSignature(base));
  assert.equal(verifyWebhookSignature({ ...base, body: '{"a":2}' }), false);
  assert.equal(verifyWebhookSignature({ ...base, secret: SECRET + "x" }), false);
  assert.equal(verifyWebhookSignature({ ...base, signature: "sha256=00" }), false);
  assert.equal(verifyWebhookSignature({ ...base, signature: undefined }), false);
  assert.equal(verifyWebhookSignature({ ...base, timestamp: String(ts + 1) }), false);
  assert.equal(verifyWebhookSignature({ ...base, now: now + 301_000 }), false);
  assert.equal(verifyWebhookSignature({ ...base, now: now - 301_000 }), false);
});

test("retry med backoff til mottakeren svarer 200, samme delivery-id", async () => {
  const hook = await receiver((n) => (n < 3 ? 500 : 200));
  const { pay, verifier, incoming, time, store } = setup({ webhook: { url: hook.url, secret: SECRET }, retryDelaysMs: [1000, 5000, 30_000] });
  const order = await pay.createOrder("pdf");
  verifier.payments = [incoming(order)];
  await pay.checkOrder(order.orderId);
  await pay.deliverDue();
  assert.equal(hook.got.length, 1);
  await pay.deliverDue();
  assert.equal(hook.got.length, 1, "ikke før backoff er ute");
  time.advance(1000);
  await pay.deliverDue();
  time.advance(4999);
  await pay.deliverDue();
  assert.equal(hook.got.length, 2);
  time.advance(1);
  await pay.deliverDue();
  assert.equal(hook.got.length, 3);
  assert.equal(store.deliveries()[0]!.state, "delivered");
  assert.equal(new Set(hook.got.map((g) => g.headers["x-adapay-delivery-id"])).size, 1);
  for (const g of hook.got) {
    assert.equal(g.headers["x-adapay-event"], "order.paid");
    assert.ok(verifyWebhookSignature({ secret: SECRET, body: g.body, signature: g.headers["x-adapay-signature"] as string, timestamp: g.headers["x-adapay-timestamp"] as string, now: time.now(), toleranceSeconds: 600 }));
  }
  await hook.close();
});

test("gir opp etter siste forsøk og merker leveransen failed", async () => {
  const hook = await receiver(() => 503);
  const { pay, verifier, incoming, time, store } = setup({ webhook: { url: hook.url, secret: SECRET }, retryDelaysMs: [10] });
  const order = await pay.createOrder("pdf");
  verifier.payments = [incoming(order)];
  await pay.checkOrder(order.orderId);
  await pay.deliverDue();
  time.advance(10);
  await pay.deliverDue();
  time.advance(10_000);
  await pay.deliverDue();
  assert.equal(hook.got.length, 2);
  assert.equal(store.deliveries()[0]!.state, "failed");
  assert.equal(store.deliveries()[0]!.lastError, "HTTP 503");
  await hook.close();
});

test("HTTP-API: pris fra server, CORS, kvittering, verifisering og begrensning", async () => {
  const { pay, verifier, incoming } = setup();
  const handler = createAdaPayHandler(pay, { allowedOrigins: ["https://butikk.example"], ordersPerMinute: 3 });
  const server = createServer((req, res) => void handler(req, res).then((done) => { if (!done) res.writeHead(404).end(); }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const post = (path: string, body: string, headers: Record<string, string> = { "content-type": "application/json" }) => fetch(base + path, { method: "POST", headers, body });
  try {
    const created = await post("/api/orders", JSON.stringify({ productId: "pdf", amountNok: 1, webhookUrl: "http://evil.example" }), { "content-type": "application/json", origin: "https://butikk.example" });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("access-control-allow-origin"), "https://butikk.example");
    const order = (await created.json()) as any;
    assert.equal(order.amountNok, 99);
    assert.equal(order.webhookUrl, undefined);
    assert.equal(pay.getOrder(order.orderId).webhookUrl, null);
    assert.equal((await fetch(base + "/api/orders/" + order.orderId, { headers: { origin: "https://evil.example" } })).headers.get("access-control-allow-origin"), null);
    assert.equal((await fetch(base + "/api/orders/" + order.orderId + "/receipt")).status, 409);
    assert.equal((await fetch(base + "/api/orders/ord_" + "0".repeat(32))).status, 404);

    verifier.fail = true;
    const degraded = (await (await fetch(base + "/api/orders/" + order.orderId + "/status")).json()) as any;
    assert.equal(degraded.status, "pending");
    assert.match(degraded.verifierError, /Prøver igjen/);
    verifier.fail = false;
    verifier.payments = [incoming(pay.getOrder(order.orderId))];
    const status = (await (await fetch(base + "/api/orders/" + order.orderId + "/status")).json()) as any;
    assert.equal(status.status, "paid");

    const receipt = (await (await fetch(base + "/api/orders/" + order.orderId + "/receipt")).json()) as any;
    const verdict = async (r: unknown) => (await (await post("/api/receipts/verify", JSON.stringify(r))).json()) as any;
    assert.equal((await verdict(receipt)).valid, true);
    assert.equal((await verdict({ ...receipt, amountNok: 1 })).valid, false);
    const html = await fetch(base + "/api/orders/" + order.orderId + "/receipt.html?download=1");
    assert.match(html.headers.get("content-disposition")!, /attachment; filename="KV-[0-9A-F]{12}\.html"/);
    assert.match(await html.text(), /ROSÅSEN AS — Testnett-demo/);

    assert.equal((await post("/api/orders", "{", undefined)).status, 400);
    assert.equal((await post("/api/orders", "productId=pdf", { "content-type": "text/plain" })).status, 415);
    assert.equal((await post("/api/orders", JSON.stringify({ productId: "pdf" }))).status, 429);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
