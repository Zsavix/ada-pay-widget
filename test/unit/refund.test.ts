// SIMULERT: refusjon og arkivering med styrbar klokke, oppdiktede transaksjoner og mock-lommebok (CSL).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaPayHandler, encodeBech32, FALLBACK_PROTOCOL_PARAMS, refundWithWallet, type AdaPayConfig, type IncomingPayment, type Order, type Refund } from "../../src/sdk/index.js";
import { SqliteStore } from "../../src/sdk/sqlite-store.js";
import { ADDRESS, receiver, SECRET, setup } from "../helpers.js";
import { inspect, mockWallet, recipientFor } from "../wallet-mock.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const RETURN = recipientFor(9);
const who = { reviewer: "Seller", note: "Kunden får pengene tilbake" };
const input = { ...who, returnAddress: RETURN };
const status = (code: number) => (e: unknown) => (e as { status?: number }).status === code;
const HASH = (c: string) => c.repeat(64);

/** Kjede der innbetalinger og refusjoner skilles på adresse. */
function world(overrides: Partial<AdaPayConfig> = {}) {
  const ctx = setup(overrides);
  const sent: (IncomingPayment & { address: string })[] = [];
  ctx.verifier.incomingPayments = async (o: Order) => {
    if (ctx.verifier.fail) throw new Error("Koios nede");
    ctx.verifier.calls++;
    return structuredClone(o.recipientAddress === ADDRESS ? ctx.verifier.payments : sent.filter((t) => t.address === o.recipientAddress));
  };
  const land = (r: Refund, txHash: string, extra: Partial<IncomingPayment> = {}) =>
    sent.push({ address: r.returnAddress, txHash, lovelace: BigInt(r.refundLovelace), confirmations: 3, blockTime: Math.floor(ctx.time.now() / 1000), messages: [r.reference], ...extra });
  return { ...ctx, sent, land };
}
type World = ReturnType<typeof world>;

async function pay(ctx: World, delta: bigint, extra: Partial<IncomingPayment> = {}, lateMs = 0) {
  const order = await ctx.pay.createOrder("pdf");
  ctx.time.advance(lateMs);
  ctx.verifier.payments.push(ctx.incoming(order, { lovelace: BigInt(order.amountLovelace) + delta, ...extra }));
  await ctx.pay.checkOrder(order.orderId, { force: true });
  const item = ctx.pay.manualReview().find((r) => r.orderId === order.orderId)!;
  return { order, item };
}

async function temp(run: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "adapay-ref-"));
  try { await run(join(dir, "r.db")); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("overbetaling godkjent: bare det overskytende refunderes, ordren forblir betalt", async () => {
  const ctx = world();
  const { order, item } = await pay(ctx, 5_000_000n);
  assert.equal(item.refundLovelace, String(BigInt(order.amountLovelace) + 5_000_000n), "avvises den, refunderes alt");
  await ctx.pay.approveReview(item.reviewId, who);
  assert.equal(ctx.pay.manualReview().length, 0);
  assert.equal(ctx.pay.refundableClosed()[0]!.refundLovelace, "5000000");
  const refund = await ctx.pay.prepareRefund(item.reviewId, input);
  assert.deepEqual([refund.rule, refund.refundLovelace], ["excess", "5000000"]);
  await ctx.pay.registerRefund(item.reviewId, refund.refundId, HASH("f"));
  ctx.land(refund, HASH("f"));
  await ctx.pay.checkRefunds();
  assert.equal(ctx.pay.refunds()[0]!.status, "completed");
  assert.equal(ctx.pay.getOrder(order.orderId).status, "paid");
  assert.ok(ctx.pay.getOrder(order.orderId).receipt);
  assert.equal(ctx.pay.refundableClosed().length, 0);
  await assert.rejects(ctx.pay.prepareRefund(item.reviewId, input), status(409));
});

test("overbetaling uten godkjenning: full refusjon lukker saken uten kvittering og sender order.refunded én gang", async () => {
  const hook = await receiver();
  const ctx = world({ webhook: { url: hook.url, secret: SECRET } });
  try {
    const { order, item } = await pay(ctx, 5_000_000n);
    const refund = await ctx.pay.prepareRefund(item.reviewId, input);
    assert.equal(refund.refundLovelace, String(BigInt(order.amountLovelace) + 5_000_000n));
    await assert.rejects(ctx.pay.approveReview(item.reviewId, who), status(409));
    await assert.rejects(ctx.pay.rejectReview(item.reviewId, who), status(409));
    const registered = await ctx.pay.registerRefund(item.reviewId, refund.refundId, HASH("f"));
    assert.equal(registered.status, "submitted", "ikke refundert før kjeden viser den");
    ctx.land(refund, HASH("f"));
    await ctx.pay.checkRefunds();
    await ctx.pay.checkRefunds();
    await ctx.pay.deliverDue();
    const end = ctx.pay.getOrder(order.orderId);
    assert.deepEqual([end.status, end.receipt], ["rejected", null]);
    assert.equal(ctx.pay.manualReview().length, 0);
    assert.equal(ctx.pay.decisions()[0]!.note, "Refundert: " + who.note);
    assert.equal(hook.got.filter((g) => g.headers["x-adapay-event"] === "order.refunded").length, 1);
    assert.deepEqual(ctx.pay.refunds()[0]!.events.map((e) => e.action), ["reserved", "submitted", "completed"]);
    const event = ctx.pay.refunds()[0]!.events.at(-1)!;
    assert.deepEqual([event.reviewer, event.note, event.refundLovelace, event.returnAddress, event.refundTxHash, event.orderId], [who.reviewer, who.note, refund.refundLovelace, RETURN, HASH("f"), order.orderId]);
  } finally {
    await ctx.pay.stop();
    await hook.close();
  }
});

test("ekstra betaling til en betalt ordre: hele den ekstra transaksjonen refunderes, ordren forblir betalt", async () => {
  const ctx = world();
  const order = await ctx.pay.createOrder("pdf");
  ctx.verifier.payments = [ctx.incoming(order)];
  await ctx.pay.checkOrder(order.orderId, { force: true });
  ctx.verifier.payments.push(ctx.incoming(order, { txHash: HASH("b"), lovelace: 6_000_000n }));
  await ctx.pay.checkOrder(order.orderId, { force: true });
  const item = ctx.pay.manualReview()[0]!;
  const refund = await ctx.pay.prepareRefund(item.reviewId, input);
  assert.deepEqual([refund.refundLovelace, refund.sourceTxHashes], ["6000000", [HASH("b")]]);
  await ctx.pay.registerRefund(item.reviewId, refund.refundId, HASH("f"));
  ctx.land(refund, HASH("f"));
  await ctx.pay.checkRefunds();
  assert.equal(ctx.pay.getOrder(order.orderId).status, "paid");
  assert.equal(ctx.pay.manualReview().length, 0);
  assert.equal(ctx.pay.refundableClosed().length, 0);
});

test("underbetaling, delt betaling, sen og uten referanse: nøyaktig mottatt beløp", async () => {
  const under = world();
  const a = await pay(under, -20_000_000n);
  assert.equal((await under.pay.prepareRefund(a.item.reviewId, input)).refundLovelace, String(BigInt(a.order.amountLovelace) - 20_000_000n));

  const split = world();
  const b = await split.pay.createOrder("pdf");
  split.verifier.payments = [split.incoming(b, { lovelace: 3_000_000n }), split.incoming(b, { txHash: HASH("b"), lovelace: BigInt(b.amountLovelace) - 3_000_000n })];
  await split.pay.checkOrder(b.orderId, { force: true });
  const s = await split.pay.prepareRefund(split.pay.manualReview()[0]!.reviewId, input);
  assert.deepEqual([s.refundLovelace, s.sourceTxHashes.length], [b.amountLovelace, 2]);
  for (const item of split.pay.manualReview()) await assert.rejects(split.pay.prepareRefund(item.reviewId, input), status(409));

  for (const [extra, lateMs, reason] of [[{}, 2 * HOUR, "late_payment"], [{ messages: [] }, 0, "missing_reference"]] as const) {
    const ctx = world();
    const c = await ctx.pay.createOrder("pdf");
    ctx.time.advance(lateMs);
    ctx.verifier.payments = [ctx.incoming(c, extra as Partial<IncomingPayment>)];
    await ctx.pay.checkOrder(c.orderId, { force: true });
    const item = ctx.pay.manualReview()[0]!;
    assert.equal(item.reason, reason);
    assert.equal((await ctx.pay.prepareRefund(item.reviewId, input)).refundLovelace, c.amountLovelace);
  }

  const unlinked = world();
  await unlinked.pay.createOrder("pdf");
  unlinked.verifier.payments = [{ txHash: HASH("c"), lovelace: 7_000_000n, confirmations: 3, blockTime: Math.floor(unlinked.time.now() / 1000), messages: [] }];
  await unlinked.pay.checkOrder(unlinked.store.list()[0]!.orderId, { force: true });
  const u = await unlinked.pay.prepareRefund(unlinked.pay.manualReview()[0]!.reviewId, input);
  assert.deepEqual([u.orderId, u.refundLovelace], [null, "7000000"]);
});

test("aldri mer enn verifisert: beløp fra kjeden gjelder, og borte/ubekreftet gir ingen reservasjon", async () => {
  const ctx = world();
  const { item } = await pay(ctx, -20_000_000n);
  const [original] = ctx.verifier.payments;
  ctx.verifier.payments = [];
  await assert.rejects(ctx.pay.prepareRefund(item.reviewId, input), status(409));
  ctx.verifier.payments = [{ ...original!, confirmations: 1 }];
  await assert.rejects(ctx.pay.prepareRefund(item.reviewId, input), status(409));
  ctx.verifier.fail = true;
  await assert.rejects(ctx.pay.prepareRefund(item.reviewId, input), status(503));
  ctx.verifier.fail = false;
  ctx.verifier.payments = [{ ...original!, lovelace: 2_000_000n }];
  assert.equal((await ctx.pay.prepareRefund(item.reviewId, input)).refundLovelace, "2000000");
});

test("returadresse: hovednett, ugyldig og egen mottakeradresse avvises; duplikat kan ikke refunderes", async () => {
  const ctx = world();
  const { item } = await pay(ctx, -1n);
  const mainnet = encodeBech32("addr", Buffer.concat([Buffer.from([0x61]), Buffer.alloc(28, 9)]));
  for (const returnAddress of [mainnet, "addr_test1qqqq", "", ADDRESS]) await assert.rejects(ctx.pay.prepareRefund(item.reviewId, { ...who, returnAddress }), status(400));
  await assert.rejects(ctx.pay.prepareRefund(item.reviewId, { ...input, note: "" }), status(400));
  assert.equal(ctx.pay.refunds().length, 0);
  const other = await ctx.pay.createOrder("pdf");
  await ctx.pay.claimTransaction(other.orderId, HASH("a"));
  const dup = ctx.pay.manualReview().find((r) => r.orderId === other.orderId)!;
  assert.equal(dup.reason, "duplicate_tx");
  assert.equal(dup.refundLovelace, null);
  await assert.rejects(ctx.pay.prepareRefund(dup.reviewId, input), status(409));
});

test("dobbel refusjon: sekvensielt og samtidig gir nøyaktig én (minne og SQLite)", () => temp(async (path) => {
  for (const store of [undefined, new SqliteStore(path)]) {
    const ctx = world(store ? { store } : {});
    const { item } = await pay(ctx, -1n);
    const results = await Promise.allSettled([ctx.pay.prepareRefund(item.reviewId, input), ctx.pay.prepareRefund(item.reviewId, input)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as { status: number }).status, 409);
    await assert.rejects(ctx.pay.prepareRefund(item.reviewId, input), status(409));
    assert.equal(ctx.pay.refunds().length, 1);
    store?.close();
  }
}));

test("to prosesser og omstart: én reservasjon, låsen og loggen overlever; samtidig godkjenning avvises", () => temp(async (path) => {
  const a = new SqliteStore(path), b = new SqliteStore(path);
  const first = world({ store: a });
  const { item } = await pay(first, 1n);
  const second = world({ store: b, now: first.time.now });
  second.verifier.payments = first.verifier.payments;
  const results = await Promise.allSettled([first.pay.prepareRefund(item.reviewId, input), second.pay.prepareRefund(item.reviewId, input)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(second.pay.approveReview(item.reviewId, who), status(409));
  const refund = first.pay.refunds()[0]!;
  // Selve lageret nekter en ny lås på samme innbetaling.
  assert.equal(b.commit({ refund: { record: { ...refund, refundId: "rf_ny" }, from: null, at: refund.createdAt } }), false);
  await first.pay.registerRefund(item.reviewId, refund.refundId, HASH("f"));
  a.close(); b.close();
  const c = new SqliteStore(path);
  const after = world({ store: c, now: first.time.now });
  after.verifier.payments = first.verifier.payments;
  await assert.rejects(after.pay.prepareRefund(item.reviewId, input), status(409));
  await assert.rejects(after.pay.approveReview(item.reviewId, who), status(409));
  assert.deepEqual(after.pay.refunds()[0]!.events.map((e) => e.action), ["reserved", "submitted"]);
  after.land(refund, HASH("f"));
  await after.pay.checkRefunds();
  assert.equal(after.pay.refunds()[0]!.status, "completed");
  await assert.rejects(after.pay.prepareRefund(item.reviewId, input), status(409));
  c.close();
}));

test("avbrudd frigir låsen; registrert transaksjon frigis bare etter TTL og når kjeden ikke har den", () => temp(async (path) => {
  const store = new SqliteStore(path);
  const ctx = world({ store });
  const { item } = await pay(ctx, -1n);
  const one = await ctx.pay.prepareRefund(item.reviewId, input);
  assert.equal((await ctx.pay.cancelRefund(item.reviewId, one.refundId, who)).status, "cancelled");
  await assert.rejects(ctx.pay.cancelRefund(item.reviewId, one.refundId, who), status(409));
  await assert.rejects(ctx.pay.registerRefund(item.reviewId, one.refundId, HASH("f")), status(409));
  const two = await ctx.pay.prepareRefund(item.reviewId, input);
  await assert.rejects(ctx.pay.registerRefund(item.reviewId, two.refundId, HASH("a")), status(409), "innbetalingen selv godtas ikke");
  await ctx.pay.registerRefund(item.reviewId, two.refundId, HASH("f"));
  assert.equal((await ctx.pay.registerRefund(item.reviewId, two.refundId, HASH("f"))).status, "submitted", "samme svar ved nytt forsøk");
  await assert.rejects(ctx.pay.registerRefund(item.reviewId, two.refundId, HASH("e")), status(409));
  await assert.rejects(ctx.pay.cancelRefund(item.reviewId, two.refundId, who), status(409));
  ctx.time.advance(41 * 60_000);
  ctx.land(two, HASH("f"), { confirmations: 1 });
  await assert.rejects(ctx.pay.cancelRefund(item.reviewId, two.refundId, who), status(409), "finnes på kjeden");
  ctx.sent.length = 0;
  assert.equal((await ctx.pay.cancelRefund(item.reviewId, two.refundId, who)).status, "cancelled");
  assert.equal((await ctx.pay.prepareRefund(item.reviewId, input)).status, "reserved");
  assert.deepEqual(ctx.pay.refunds()[0]!.events.map((e) => e.action), ["reserved", "cancelled"]);
  store.close();
}));

test("fullføres bare med riktig beløp, referanse og bekreftelser; veksel til egen adresse er ikke en innbetaling", async () => {
  const ctx = world();
  const { order, item } = await pay(ctx, -1n);
  const refund = await ctx.pay.prepareRefund(item.reviewId, input);
  await ctx.pay.registerRefund(item.reviewId, refund.refundId, HASH("f"));
  for (const bad of [{ lovelace: 1_000_000n }, { messages: [] }, { confirmations: 2 }]) {
    ctx.sent.length = 0;
    ctx.land(refund, HASH("f"), bad);
    await ctx.pay.checkRefunds();
    assert.equal(ctx.pay.refunds()[0]!.status, "submitted");
  }
  ctx.verifier.payments.push({ txHash: HASH("f"), lovelace: 9_000_000n, confirmations: 3, blockTime: Math.floor(ctx.time.now() / 1000), messages: [refund.reference] });
  await ctx.pay.checkOrder(order.orderId, { force: true });
  assert.ok(ctx.pay.manualReview().every((r) => r.txHash !== HASH("f")));
});

test("CIP-30-refusjon: CBOR med AP-REFUND i 674 (lest med CSL), registrert før sending; avslag og hovednett frigir", async () => {
  const ctx = world();
  const { item } = await pay(ctx, -20_000_000n);
  const mock = mockWallet([1_000_000_000n]);
  const submitted: string[] = [];
  let networkId = 0, decline = false;
  const wallet = { key: "mock", name: "Mock", enable: async () => ({
    getNetworkId: async () => networkId, getUtxos: async () => mock.utxos, getChangeAddress: async () => mock.changeAddress,
    signTx: async (tx: string) => { if (decline) throw { code: 2, info: "User declined to sign" }; return mock.sign(tx); },
    submitTx: async (tx: string) => { assert.equal(ctx.pay.refunds().at(-1)!.status, "submitted", "registrert først"); submitted.push(tx); return ""; },
  }) };
  const run = async (address = RETURN) => {
    const refund = await ctx.pay.prepareRefund(item.reviewId, { ...who, returnAddress: address });
    return refundWithWallet({
      wallet, refund, now: ctx.time.now, protocolParams: async () => FALLBACK_PROTOCOL_PARAMS,
      register: (hash) => ctx.pay.registerRefund(item.reviewId, refund.refundId, hash),
      cancel: (reason) => ctx.pay.cancelRefund(item.reviewId, refund.refundId, { reviewer: "Seller", note: reason }),
    });
  };
  decline = true;
  await assert.rejects(run(), /avslo signeringen/);
  decline = false;
  networkId = 1;
  await assert.rejects(run(), /hovednett/);
  networkId = 0;
  assert.equal(submitted.length, 0);
  assert.deepEqual(ctx.pay.refunds().map((r) => r.status), ["cancelled", "cancelled"]);
  assert.deepEqual(ctx.pay.refunds()[0]!.events.map((e) => e.action), ["reserved", "cancelled"]);
  const { txHash } = await run();
  const refund = ctx.pay.refunds().at(-1)!;
  const tx = inspect(submitted[0]!, RETURN);
  assert.match(refund.reference, /^AP-REFUND-[0-9A-F]{10}$/);
  assert.deepEqual(tx.message, { msg: [refund.reference] });
  assert.equal(tx.paid, BigInt(refund.refundLovelace));
  assert.equal(tx.txHash, txHash);
  assert.equal(refund.refundTxHash, txHash);
});

test("HTTP: refusjonsendepunktene krever token og eget opphav", async () => {
  const ctx = world();
  const { item } = await pay(ctx, -1n);
  const token = "selger-token-bare-i-testen";
  const handle = createAdaPayHandler(ctx.pay, { authorizeReview: (req) => req.headers.authorization === "Bearer " + token });
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/manual-review/" + item.reviewId + "/refund/";
  const post = (step: string, headers: Record<string, string>, body: unknown = input) => fetch(base + step, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const auth = { authorization: "Bearer " + token };
  try {
    for (const step of ["prepare", "confirm", "cancel"]) {
      assert.equal((await post(step, {})).status, 401);
      assert.equal((await post(step, { authorization: "Bearer feil" })).status, 401);
      assert.equal((await post(step, { ...auth, origin: "https://annen.example" })).status, 403);
    }
    assert.equal(ctx.pay.refunds().length, 0);
    const prepared = await post("prepare", auth);
    assert.equal(prepared.status, 201);
    const { refundId } = (await prepared.json()) as Refund;
    assert.equal((await post("prepare", auth)).status, 409);
    assert.equal((await post("confirm", auth, { refundId, refundTxHash: HASH("f") })).status, 200);
    assert.equal((await post("cancel", auth, { ...who, refundId })).status, 409);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("arkivering: gammel ubetalt ordre går ut av den aktive køen; sen betaling etter 45 døgn gir manual_review", () => temp(async (path) => {
  for (const extra of [{}, { messages: [] }] as Partial<IncomingPayment>[]) {
    const store = new SqliteStore(path + (extra.messages ? "2" : ""));
    const ctx = world({ store });
    const order = await ctx.pay.createOrder("pdf");
    ctx.time.advance(HOUR);
    await ctx.pay.checkOrder(order.orderId, { force: true });
    ctx.time.advance(29 * DAY);
    assert.equal(ctx.pay.archiveExpired(), 0);
    ctx.time.advance(2 * DAY);
    assert.equal(ctx.pay.archiveExpired(), 1);
    assert.equal(ctx.pay.activeOrders().length, 0);
    const archived = ctx.pay.getOrder(order.orderId);
    assert.equal(archived.status, "archived");
    assert.ok(archived.archivedAt);
    ctx.time.advance(14 * DAY); // 45 døgn etter frist
    ctx.verifier.payments = [ctx.incoming(order, extra)];
    ctx.pay.start(5);
    for (let i = 0; i < 200 && ctx.pay.getOrder(order.orderId).status === "archived"; i++) await new Promise((r) => setTimeout(r, 5));
    await ctx.pay.stop();
    const late = ctx.pay.getOrder(order.orderId);
    assert.deepEqual([late.status, late.reviewReason, late.receipt], ["manual_review", "late_payment", null]);
    assert.ok(ctx.pay.manualReview()[0]!.reasons.includes(extra.messages ? "missing_reference" : "late_payment"));
    store.close();
  }
}));

test("arkiverte ordrer koster ett adresseoppslag til sammen, og archiveAfterMs kan stilles", async () => {
  const ctx = world({ archiveAfterMs: DAY });
  const orders = [];
  for (let i = 0; i < 25; i++) orders.push(await ctx.pay.createOrder("pdf"));
  ctx.time.advance(2 * HOUR);
  await ctx.pay.checkOrder(orders[0]!.orderId, { force: true });
  ctx.time.advance(2 * DAY);
  ctx.pay.archiveExpired();
  assert.equal(ctx.pay.activeOrders().length, 0);
  ctx.time.advance(10 * DAY);
  const calls = ctx.verifier.calls;
  ctx.pay.start(5);
  await new Promise((r) => setTimeout(r, 60));
  await ctx.pay.stop();
  assert.equal(ctx.verifier.calls - calls, 1);
});
