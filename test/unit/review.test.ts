// SIMULERT: oppdiktede transaksjoner og klokke. Ikke bevis for noe på Preprod.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaPayError, createAdaPayHandler, MemoryStore, SqliteStore, type AdaPayConfig, type Order, type OrderStore } from "../../src/sdk/index.js";
import { SECRET, setup } from "../helpers.js";

const hook = { url: "http://127.0.0.1:9/x", secret: SECRET };
const quiet = (async () => new Response(null)) as typeof fetch;
const make = (store: OrderStore, extra: Partial<AdaPayConfig> = {}) => setup({ store, webhook: hook, fetch: quiet, ...extra });
const tx = (c: string) => c.repeat(64);

/** Felles krav: aldri paid, aldri kvittering, aldri order.paid. */
function neverApproved(order: Order, store: OrderStore) {
  assert.notEqual(order.status, "paid");
  assert.equal(order.receipt, null);
  assert.ok(!store.deliveries(order.orderId).some((d) => d.event === "order.paid"));
}
const events = (store: OrderStore) => store.deliveries().map((d) => d.event);

for (const [name, newStore] of [["minne", () => new MemoryStore()], ["sqlite", () => new SqliteStore(":memory:")]] as const) {
  test("[SIMULERT] 1 underbetaling: nøyaktig manglende beløp, idempotent webhook (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const order = await pay.createOrder("pdf");
    const short = incoming(order, { lovelace: BigInt(order.amountLovelace) - 1_234_567n, confirmations: 50 });
    verifier.payments = [short];
    let now = await pay.checkOrder(order.orderId);
    now = await pay.checkOrder(order.orderId);
    assert.equal(now.status, "underpaid");
    assert.equal(now.reviewReason, "underpayment");
    assert.equal(now.missingLovelace, "1234567");
    neverApproved(now, store);
    assert.deepEqual(events(store), ["order.underpaid"]);
    const [item, ...rest] = pay.manualReview();
    assert.equal(rest.length, 0);
    assert.deepEqual([item!.reason, item!.missingLovelace, item!.txHash, item!.orderId], ["underpayment", "1234567", tx("a"), order.orderId]);

    // Påfyll gir ikke automatisk godkjenning.
    verifier.payments = [short, incoming(order, { txHash: tx("b"), lovelace: 1_234_567n })];
    const topped = await pay.checkOrder(order.orderId);
    assert.equal(topped.status, "manual_review");
    assert.equal(topped.reviewReason, "split_payment");
    assert.equal(topped.missingLovelace, "0");
    neverApproved(topped, store);
  });

  test("[SIMULERT] 2 overbetaling: nøyaktig overskytende, ingen kvittering (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const order = await pay.createOrder("pdf");
    verifier.payments = [incoming(order, { lovelace: BigInt(order.amountLovelace) + 1n, confirmations: 99 })];
    await pay.checkOrder(order.orderId);
    const now = await pay.checkOrder(order.orderId);
    assert.deepEqual([now.status, now.reviewReason, now.overpaidLovelace, now.missingLovelace], ["manual_review", "overpayment", "1", "0"]);
    neverApproved(now, store);
    assert.deepEqual(events(store), ["order.manual_review"]);
    assert.equal(pay.manualReview()[0]!.overpaidLovelace, "1");
  });

  test("[SIMULERT] 3 sen betaling med riktig beløp og referanse (" + name + ")", async () => {
    const { pay, verifier, incoming, store, time } = make(newStore());
    const order = await pay.createOrder("pdf");
    time.advance(901_000);
    verifier.payments = [incoming(order)];
    const now = await pay.checkOrder(order.orderId);
    assert.deepEqual([now.status, now.reviewReason], ["manual_review", "late_payment"]);
    neverApproved(now, store);
    const item = pay.manualReview()[0]!;
    assert.equal(item.expiresAt, order.expiresAt);
    assert.equal(item.paidAt, new Date(time.now()).toISOString());
    assert.equal(item.txHash, tx("a"));
  });

  test("[SIMULERT] 3 sen betaling etter at ordren er utløpt, også innen fristen men oppdaget sent (" + name + ")", async () => {
    for (const lateBlock of [true, false]) {
      const { pay, verifier, incoming, store, time } = make(newStore());
      const order = await pay.createOrder("pdf");
      const early = incoming(order);
      time.advance(3_600_000);
      assert.equal((await pay.checkOrder(order.orderId)).status, "expired");
      verifier.payments = [lateBlock ? incoming(order) : early];
      const now = await pay.checkOrder(order.orderId);
      assert.deepEqual([now.status, now.reviewReason], ["manual_review", "late_payment"]);
      neverApproved(now, store);
      assert.deepEqual(events(store), ["order.expired", "order.manual_review"]);
    }
  });

  test("[SIMULERT] 4 manglende referanse: eksakt beløp er bare en kandidat (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const order = await pay.createOrder("pdf");
    verifier.payments = [incoming(order, { messages: [], confirmations: 99 })];
    const now = await pay.checkOrder(order.orderId);
    assert.deepEqual([now.status, now.reviewReason, now.missingLovelace], ["manual_review", "missing_reference", "0"]);
    neverApproved(now, store);
    // Riktig betaling etterpå godkjennes heller ikke automatisk.
    verifier.payments.push(incoming(order, { txHash: tx("b") }));
    const later = await pay.checkOrder(order.orderId);
    assert.equal(later.status, "manual_review");
    neverApproved(later, store);
  });

  test("[SIMULERT] 4 ukoblet, ukjent og tvetydig referanse (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const a = await pay.createOrder("pdf");
    const b = await pay.createOrder("pdf");
    verifier.payments = [
      incoming(a, { txHash: tx("1"), messages: [], lovelace: 5_000_000n }),
      incoming(a, { txHash: tx("2"), messages: ["AP-0000000000"] }),
    ];
    assert.equal((await pay.checkOrder(a.orderId)).status, "pending");
    await pay.checkOrder(a.orderId);
    assert.deepEqual(pay.manualReview().map((r) => [r.orderId, r.reason]), [[null, "missing_reference"], [null, "missing_reference"]]);
    assert.deepEqual(events(store), ["order.manual_review", "order.manual_review"]);

    verifier.payments = [incoming(a, { txHash: tx("3"), messages: [a.reference, b.reference] })];
    for (const o of [a, b]) {
      const now = await pay.checkOrder(o.orderId);
      assert.deepEqual([now.status, now.reviewReason], ["manual_review", "missing_reference"]);
      neverApproved(now, store);
    }
    assert.equal(store.claimedBy(tx("3")), "");
  });

  test("[SIMULERT] 5 samme tx på to ordrer: andre får duplicate_tx, første står (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const a = await pay.createOrder("pdf");
    verifier.payments = [incoming(a)];
    assert.equal((await pay.checkOrder(a.orderId)).status, "paid");
    const b = await pay.createOrder("pdf");
    // a) kjøper oppgir samme tx på en ny ordre
    const claimed = await pay.claimTransaction(b.orderId, tx("a"));
    assert.deepEqual([claimed.status, claimed.reviewReason, claimed.claimedByOrderId], ["manual_review", "duplicate_tx", a.orderId]);
    neverApproved(claimed, store);
    assert.equal("claimedByOrderId" in pay.publicOrder(claimed), false, "andres ordre-ID lekker ikke til kjøper");
    // b) kjeden/verifiseren melder samme hash med en tredje ordres referanse
    const c = await pay.createOrder("pdf");
    verifier.payments = [incoming(c)];
    const replay = await pay.checkOrder(c.orderId);
    assert.deepEqual([replay.status, replay.reviewReason, replay.claimedByOrderId], ["manual_review", "duplicate_tx", a.orderId]);
    neverApproved(replay, store);
    await pay.checkOrder(c.orderId);
    assert.equal(pay.manualReview().filter((r) => r.reason === "duplicate_tx").length, 2);
    assert.equal(store.claimedBy(tx("a")), a.orderId);
    assert.equal(pay.getOrder(a.orderId).status, "paid");
    assert.deepEqual(events(store), ["order.paid", "order.manual_review", "order.manual_review"]);
    // d) selv en korrekt betaling på b etterpå krever et menneske
    verifier.payments = [incoming(b, { txHash: tx("b") })];
    const after = await pay.checkOrder(b.orderId);
    assert.equal(after.status, "manual_review");
    neverApproved(after, store);
  });

  test("[SIMULERT] ekstra betaling til betalt ordre blir egen kontrollsak (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const order = await pay.createOrder("pdf");
    verifier.payments = [incoming(order)];
    await pay.checkOrder(order.orderId);
    verifier.payments.push(incoming(order, { txHash: tx("b") }));
    await pay.checkOrder(order.orderId);
    const now = await pay.checkOrder(order.orderId);
    assert.equal(now.status, "paid");
    assert.deepEqual(pay.manualReview().map((r) => [r.reason, r.txHash, r.overpaidLovelace]), [["overpayment", tx("b"), order.amountLovelace]]);
    assert.deepEqual(events(store), ["order.paid", "order.manual_review"]);
  });

  test("[SIMULERT] oppgitt tx på en delbetalt ordre summeres og blir til kontroll (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const order = await pay.createOrder("pdf");
    const half = BigInt(order.amountLovelace) / 2n;
    const part = incoming(order, { lovelace: half });
    const loose = incoming(order, { txHash: tx("7"), messages: [], lovelace: BigInt(order.amountLovelace) - half });
    verifier.payments = [part, loose];
    assert.equal((await pay.checkOrder(order.orderId)).status, "underpaid");
    const claimed = await pay.claimTransaction(order.orderId, tx("7"));
    assert.deepEqual([claimed.status, claimed.reviewReason, claimed.paidLovelace], ["manual_review", "missing_reference", order.amountLovelace]);
    const again = await pay.checkOrder(order.orderId);
    assert.deepEqual([again.status, again.paidLovelace, again.missingLovelace], ["manual_review", order.amountLovelace, "0"]);
    neverApproved(again, store);
  });

  test("[SIMULERT] kjøperens oppgitte tx gir aldri godkjenning, og to kjøpere kan ikke dele den (" + name + ")", async () => {
    const { pay, verifier, incoming, store } = make(newStore());
    const a = await pay.createOrder("pdf");
    const b = await pay.createOrder("pdf");
    verifier.payments = [incoming(a, { txHash: tx("9"), messages: [], lovelace: 7_000_000n })];
    await assert.rejects(pay.claimTransaction(a.orderId, "xyz"), (e: AdaPayError) => e.status === 400);
    await assert.rejects(pay.claimTransaction(a.orderId, tx("8")), (e: AdaPayError) => e.status === 404);
    const first = await pay.claimTransaction(a.orderId, tx("9"));
    assert.deepEqual([first.status, first.reviewReason], ["manual_review", "missing_reference"]);
    neverApproved(first, store);
    const second = await pay.claimTransaction(b.orderId, tx("9"));
    assert.deepEqual([second.reviewReason, second.claimedByOrderId], ["duplicate_tx", a.orderId]);
    neverApproved(second, store);
    assert.equal(pay.manualReview().some((r) => r.orderId === null), false);
  });
}

test("[SIMULERT] 5 brukt txHash overlever omstart i SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adapay-dup-"));
  const path = join(dir, "d.db");
  try {
    const one = make(new SqliteStore(path));
    const a = await one.pay.createOrder("pdf");
    one.verifier.payments = [one.incoming(a)];
    assert.equal((await one.pay.checkOrder(a.orderId)).status, "paid");
    const u = await one.pay.createOrder("pdf");
    one.verifier.payments = [one.incoming(u, { txHash: tx("5"), messages: [], lovelace: 3_000_000n })];
    await one.pay.checkOrder(u.orderId);
    await one.pay.stop();
    one.store.close();

    const two = make(new SqliteStore(path));
    assert.equal(two.store.claimedBy(tx("a")), a.orderId);
    assert.equal(two.store.claimedBy(tx("5")), "");
    assert.equal(two.pay.manualReview().length, 1);
    const b = await two.pay.createOrder("pdf");
    two.verifier.payments = [two.incoming(b)];
    const dup = await two.pay.checkOrder(b.orderId);
    assert.deepEqual([dup.status, dup.reviewReason, dup.claimedByOrderId], ["manual_review", "duplicate_tx", a.orderId]);
    neverApproved(dup, two.store);
    await two.pay.stop();
    two.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[SIMULERT] GET /api/manual-review krever tilgang og har ingen CORS", async () => {
  const { pay, verifier, incoming } = setup();
  const order = await pay.createOrder("pdf");
  verifier.payments = [incoming(order, { lovelace: 2_000_000n })];
  await pay.checkOrder(order.orderId);
  for (const [authorize, expected] of [[undefined, 404], [() => false, 401], [() => true, 200]] as const) {
    const handler = createAdaPayHandler(pay, { authorizeReview: authorize, allowedOrigins: ["https://butikk.example"] });
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const res = await fetch("http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/manual-review", { headers: { origin: "https://butikk.example" } });
    assert.equal(res.status, expected);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    if (expected === 200) assert.equal(((await res.json()) as any).items[0].reason, "underpayment");
    server.close();
    server.closeAllConnections();
  }
});
