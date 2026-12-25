import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaPayError, MemoryStore, SqliteStore, verifyReceipt, type OrderStore } from "../../src/sdk/index.js";
import { receiver, SECRET, setup } from "../helpers.js";

const stores: [string, () => OrderStore][] = [["minne", () => new MemoryStore()], ["sqlite", () => new SqliteStore(":memory:")]];

test("ny ordre: kurs, kurslås, utløp og unik referanse", async () => {
  const { pay, time, verifier } = setup();
  const a = await pay.createOrder("pdf");
  const b = await pay.createOrder("pdf");
  assert.equal(a.rate.source, "testkurs");
  assert.ok(BigInt(a.amountLovelace) > 76_153_847n && BigInt(a.amountLovelace) < 76_156_000n);
  assert.notEqual(a.amountLovelace, b.amountLovelace);
  assert.notEqual(a.reference, b.reference);
  assert.equal(Date.parse(a.expiresAt) - time.now(), 900_000);
  assert.equal(verifier.calls, 0);
  assert.match(pay.publicOrder(a).paymentUri, /^web\+cardano:addr_test1[a-z0-9]+\?amount=76\.\d{6}$/);
  assert.equal("webhookUrl" in pay.publicOrder(a), false);
  await assert.rejects(pay.createOrder("finnes-ikke"), (e: AdaPayError) => e.status === 404);
  await assert.rejects(pay.createOrder("liten"), (e: AdaPayError) => e.status === 422);
});

test("kursen er låst på ordren selv om markedet endrer seg", async () => {
  let rate = "1.30000000";
  const { pay, time, verifier, incoming } = setup({ rates: { getRate: async () => ({ adaNok: rate, source: "s", fetchedAt: "2026-12-25T12:00:00.000Z" }) } });
  const order = await pay.createOrder("pdf");
  rate = "0.50000000";
  time.advance(60_000);
  verifier.payments = [incoming(order)];
  const paid = await pay.checkOrder(order.orderId);
  assert.equal(paid.status, "paid");
  assert.equal(paid.receipt!.adaNokRate, "1.30000000");
});

for (const [name, makeStore] of stores) {
  test("confirming -> paid ved terskel, én kvittering og én webhook (" + name + ")", async () => {
    const hook = await receiver();
    const { pay, verifier, store, incoming } = setup({ store: makeStore(), webhook: { url: hook.url, secret: SECRET } });
    const order = await pay.createOrder("pdf");
    verifier.payments = [incoming(order, { confirmations: 2 })];
    const waiting = await pay.checkOrder(order.orderId);
    assert.equal(waiting.status, "confirming");
    assert.equal(waiting.receipt, null);
    assert.equal(store.deliveries().length, 0);
    verifier.payments = [incoming(order, { confirmations: 3 })];
    const results = await Promise.all(Array.from({ length: 5 }, () => pay.checkOrder(order.orderId)));
    assert.ok(results.every((r) => r.status === "paid"));
    const receipt = results[0]!.receipt!;
    const again = await pay.checkOrder(order.orderId);
    assert.deepEqual(again.receipt, receipt);
    await pay.deliverDue();
    await pay.deliverDue();
    assert.equal(hook.got.length, 1);
    assert.equal(store.deliveries(order.orderId).length, 1);
    assert.equal(store.claimedBy("a".repeat(64)), order.orderId);
    await hook.close();
  });

  test("en transaksjon kan bare gjøre opp én ordre (" + name + ")", async () => {
    const { pay, verifier, incoming } = setup({ store: makeStore() });
    const a = await pay.createOrder("pdf");
    const b = await pay.createOrder("pdf");
    verifier.payments = [incoming(a, { messages: [a.reference] })];
    assert.equal((await pay.checkOrder(a.orderId)).status, "paid");
    verifier.payments = [incoming(b, { messages: [b.reference] })]; // samme txHash
    const second = await pay.checkOrder(b.orderId);
    assert.equal(second.status, "manual_review");
    assert.equal(second.reviewReason, "duplicate_tx");
    assert.equal(second.receipt, null);
  });

  test("versjonskonflikt avvises (" + name + ")", async () => {
    const { pay, store } = setup({ store: makeStore() });
    const order = await pay.createOrder("pdf");
    assert.equal(store.commit({ order, expectedVersion: 0 }), true);
    assert.equal(store.commit({ order, expectedVersion: 0 }), false);
  });
}

test("egen adresse per ordre fanger delbetaling uten referanse", async () => {
  const { ADDRESS } = await import("../helpers.js");
  const { pay, verifier, incoming } = setup({ recipientAddress: undefined, addressForOrder: () => ADDRESS });
  const order = await pay.createOrder("pdf");
  verifier.payments = [incoming(order, { lovelace: 2_000_000n })];
  assert.equal((await pay.checkOrder(order.orderId)).status, "underpaid");
});

test("utløp: expired etter frist + slingringsmonn, én webhook", async () => {
  const { pay, time, store } = setup({ webhook: { url: "http://127.0.0.1:9/x", secret: SECRET }, retryDelaysMs: [], fetch: (async () => new Response(null)) as typeof fetch });
  const order = await pay.createOrder("pdf");
  time.advance(900_000 + 60_000);
  assert.equal((await pay.checkOrder(order.orderId)).status, "pending");
  time.advance(61_000);
  const expired = await pay.checkOrder(order.orderId);
  assert.equal(expired.status, "expired");
  assert.equal(expired.receipt, null);
  await pay.checkOrder(order.orderId);
  assert.deepEqual(store.deliveries().map((d) => d.event), ["order.expired"]);
});

test("betalt i tide blir paid selv om bekreftelsene kommer etter fristen", async () => {
  const { pay, verifier, incoming, time } = setup();
  const order = await pay.createOrder("pdf");
  time.advance(890_000);
  const tx = incoming(order, { confirmations: 1 });
  verifier.payments = [tx];
  time.advance(600_000);
  assert.equal((await pay.checkOrder(order.orderId)).status, "confirming");
  verifier.payments = [{ ...tx, confirmations: 3 }];
  assert.equal((await pay.checkOrder(order.orderId)).status, "paid");
});

test("kjedefeil gir aldri expired; og oppslag struper seg selv", async () => {
  const { pay, verifier, time } = setup({ checkIntervalMs: 10_000 });
  const order = await pay.createOrder("pdf");
  verifier.fail = true;
  time.advance(2_000_000);
  await assert.rejects(pay.checkOrder(order.orderId), /Koios nede/);
  assert.equal(pay.getOrder(order.orderId).status, "pending");
  await pay.checkOrder(order.orderId);
  assert.equal(verifier.calls, 1);
});

test("kvittering: verifyReceipt godtar ekte og avviser tuklet", async () => {
  const { pay, verifier, incoming } = setup();
  const order = await pay.createOrder("pdf");
  verifier.payments = [incoming(order, { confirmations: 7 })];
  const receipt = (await pay.checkOrder(order.orderId)).receipt!;
  assert.equal(receipt.merchantName, "ROSÅSEN AS — Testnett-demo");
  assert.equal(receipt.network, "preprod");
  assert.equal(receipt.confirmations, 7);
  assert.equal(receipt.paidLovelace, order.amountLovelace);
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
  assert.ok(verifyReceipt(receipt));
  assert.ok(verifyReceipt(JSON.parse(JSON.stringify(receipt))));
  assert.equal(verifyReceipt({ ...receipt, amountNok: 1 }), false);
  assert.equal(verifyReceipt({ ...receipt, ekstra: true }), false);
  assert.equal(verifyReceipt(null), false);
});

test("SQLite: ordre, kvittering, tx-krav og webhook-kø overlever omstart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adapay-"));
  const path = join(dir, "a.db");
  const hook = await receiver();
  const one = setup({ store: new SqliteStore(path), webhook: { url: hook.url, secret: SECRET }, fetch: (async () => { throw new Error("nede"); }) as typeof fetch });
  const order = await one.pay.createOrder("pdf");
  one.verifier.payments = [one.incoming(order)];
  const paid = await one.pay.checkOrder(order.orderId);
  await one.pay.stop();
  one.store.close();

  const two = setup({ store: new SqliteStore(path), webhook: { url: hook.url, secret: SECRET } });
  two.time.advance(5000);
  assert.deepEqual(two.pay.getOrder(order.orderId), paid);
  assert.equal(two.store.claimedBy("a".repeat(64)), order.orderId);
  assert.equal(two.store.deliveries()[0]!.state, "queued");
  await two.pay.deliverDue();
  assert.equal(two.store.deliveries()[0]!.state, "delivered");
  assert.equal(hook.got.length, 1);
  await two.pay.stop();
  two.store.close();
  await hook.close();
  rmSync(dir, { recursive: true, force: true });
});

test("serverens poller gjør opp ordren uten at nettleseren spør", async () => {
  const { pay, verifier, incoming } = setup();
  const order = await pay.createOrder("pdf");
  verifier.payments = [incoming(order)];
  pay.start(10);
  for (let i = 0; i < 100 && pay.getOrder(order.orderId).status !== "paid"; i++) await new Promise((r) => setTimeout(r, 10));
  await pay.stop();
  assert.equal(pay.getOrder(order.orderId).status, "paid");
});

test("kun testnett-konfigurasjon godtas", () => {
  assert.throws(() => setup({ recipientAddress: "addr1qxyz" }), /Preprod/);
  assert.throws(() => setup({ webhook: { url: "file:///tmp/x", secret: SECRET } }), /http/);
  assert.throws(() => setup({ webhook: { url: "http://127.0.0.1/x", secret: "kort" } }), /16 tegn/);
  assert.throws(() => setup({ minConfirmations: 0 }), /minst 1/);
});
