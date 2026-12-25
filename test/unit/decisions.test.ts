// SIMULERT: godkjenn/avvis, revisjonslogg og overvåking forbi 24 timer. Ingen kjede involvert.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaPayHandler, verifyReceipt, type AdaPayConfig, type Order } from "../../src/sdk/index.js";
import { SqliteStore } from "../../src/sdk/sqlite-store.js";
import { receiver, SECRET, setup } from "../helpers.js";

const HOUR = 3_600_000;
const who = { reviewer: "Seller", note: "Sjekket mot lommeboken" };
const status = (code: number) => (e: unknown) => (e as { status?: number }).status === code;
type Ctx = ReturnType<typeof setup>;

/** Ordre med én sen betaling som ligger til kontroll. */
async function lateCase(ctx: Ctx, hoursLate = 1, tx = "a") {
  const order = await ctx.pay.createOrder("pdf");
  ctx.time.advance(900_000 + hoursLate * HOUR);
  ctx.verifier.payments.push(ctx.incoming(order, { txHash: tx.repeat(64) }));
  const held = await ctx.pay.checkOrder(order.orderId, { force: true });
  assert.equal(held.status, "manual_review");
  assert.equal(held.reviewReason, "late_payment");
  return { order: held, item: ctx.pay.manualReview().find((r) => r.orderId === order.orderId)! };
}

async function withHook(run: (ctx: Ctx, hook: Awaited<ReturnType<typeof receiver>>) => Promise<void>, overrides: Partial<AdaPayConfig> = {}) {
  const hook = await receiver();
  const ctx = setup({ webhook: { url: hook.url, secret: SECRET }, ...overrides });
  try {
    await run(ctx, hook);
  } finally {
    await ctx.pay.stop();
    await hook.close();
  }
}
const events = (hook: { got: { headers: Record<string, unknown> }[] }, name: string) => hook.got.filter((g) => g.headers["x-adapay-event"] === name).length;

async function temp(run: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "adapay-dec-"));
  try { await run(join(dir, "d.db")); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("godkjenn: paid, én kvittering, én webhook og logg", () => withHook(async (ctx, hook) => {
  const { order, item } = await lateCase(ctx);
  assert.equal(item.approvable, true);
  const { decision, order: paid } = await ctx.pay.approveReview(item.reviewId, who);
  assert.equal(paid.status, "paid");
  assert.equal(paid.resolution, "approved");
  assert.ok(verifyReceipt(paid.receipt));
  assert.deepEqual(paid.receipt!.manualApproval, { reviewId: item.reviewId, reason: "late_payment" });
  assert.equal(decision.originalReason, "late_payment");
  assert.equal(decision.txHash, "a".repeat(64));
  assert.equal(decision.receivedLovelace, order.amountLovelace);
  assert.equal(decision.role, "seller_token");
  await assert.rejects(ctx.pay.rejectReview(item.reviewId, who), status(409));
  await ctx.pay.checkOrder(order.orderId, { force: true });
  await ctx.pay.deliverDue();
  assert.equal(events(hook, "order.paid"), 1);
  assert.equal(ctx.pay.getOrder(order.orderId).receipt!.receiptId, paid.receipt!.receiptId);
  assert.equal(ctx.pay.manualReview().length, 0);
  assert.equal(ctx.pay.decisions().length, 1);
}));

test("avvis: lukket, ingen kvittering, én rejected-webhook, ikke overvåket mer", () => withHook(async (ctx, hook) => {
  const { order, item } = await lateCase(ctx);
  const { order: closed } = await ctx.pay.rejectReview(item.reviewId, who);
  assert.equal(closed!.status, "rejected");
  assert.equal(closed!.receipt, null);
  await assert.rejects(ctx.pay.rejectReview(item.reviewId, who), status(409));
  await assert.rejects(ctx.pay.approveReview(item.reviewId, who), status(409));
  await assert.rejects(ctx.pay.claimTransaction(order.orderId, "b".repeat(64)), status(409));
  const calls = ctx.verifier.calls;
  ctx.time.advance(30 * 24 * HOUR);
  await ctx.pay.checkOrder(order.orderId, { force: true });
  await ctx.pay.deliverDue();
  assert.equal(ctx.verifier.calls, calls);
  assert.equal(events(hook, "order.manual_review_rejected"), 1);
  assert.equal(events(hook, "order.paid"), 0);
  assert.equal(ctx.pay.decisions()[0]!.action, "rejected");
}));

test("begrunnelse og behandler er påkrevd", async () => {
  const ctx = setup();
  const { item } = await lateCase(ctx);
  for (const bad of [{ reviewer: "", note: "grunn" }, { reviewer: "D", note: "  " }, { reviewer: "D".repeat(81), note: "grunn" }]) {
    await assert.rejects(ctx.pay.approveReview(item.reviewId, bad), status(400));
    await assert.rejects(ctx.pay.rejectReview(item.reviewId, bad), status(400));
  }
  await assert.rejects(ctx.pay.approveReview("rv_" + "0".repeat(24), who), status(404));
});

test("samtidige kall: nøyaktig én avgjørelse går gjennom (minne og SQLite)", () => temp(async (path) => {
  for (const store of [undefined, new SqliteStore(path)]) {
    await withHook(async (ctx, hook) => {
      const { item } = await lateCase(ctx);
      {
        const results = await Promise.allSettled([ctx.pay.approveReview(item.reviewId, who), ctx.pay.approveReview(item.reviewId, who)]);
        assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
        assert.equal(((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as { status: number }).status, 409);
      }
      await ctx.pay.deliverDue();
      assert.equal(ctx.pay.decisions().length, 1);
      assert.equal(events(hook, "order.paid"), 1);
    }, store ? { store } : {});
    store?.close();
  }
}));

test("godkjenn og avvis samtidig: bare én vinner", async () => {
  const ctx = setup();
  const { order, item } = await lateCase(ctx);
  const results = await Promise.allSettled([ctx.pay.approveReview(item.reviewId, who), ctx.pay.rejectReview(item.reviewId, who)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(ctx.pay.decisions().length, 1);
  const end = ctx.pay.getOrder(order.orderId);
  assert.equal(end.status, ctx.pay.decisions()[0]!.action === "approved" ? "paid" : "rejected");
});

test("to prosesser mot samme database og omstart: kun én godkjenning, loggen overlever", () => temp(async (path) => {
  const a = new SqliteStore(path), b = new SqliteStore(path);
  const first = setup({ store: a });
  const { order, item } = await lateCase(first);
  const second = setup({ store: b, now: first.time.now, verifier: first.verifier });
  const results = await Promise.allSettled([first.pay.approveReview(item.reviewId, who), second.pay.approveReview(item.reviewId, who)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const receiptId = first.pay.getOrder(order.orderId).receipt!.receiptId;
  a.close(); b.close();
  const c = new SqliteStore(path);
  const after = setup({ store: c, now: first.time.now, verifier: first.verifier });
  await assert.rejects(after.pay.approveReview(item.reviewId, who), status(409));
  await assert.rejects(after.pay.rejectReview(item.reviewId, who), status(409));
  assert.equal(after.pay.decisions().length, 1);
  assert.equal(after.pay.decisions()[0]!.note, who.note);
  assert.equal(after.pay.getOrder(order.orderId).receipt!.receiptId, receiptId);
  c.close();
}));

test("selve lageret nekter å lukke samme sak to ganger", () => temp(async (path) => {
  const store = new SqliteStore(path);
  const ctx = setup({ store });
  const { item } = await lateCase(ctx);
  const { decision } = await ctx.pay.rejectReview(item.reviewId, who);
  assert.equal(store.commit({ decision: { ...decision, action: "approved" } }), false);
  assert.equal(store.decisions().length, 1);
  store.close();
}));

test("duplicate_tx kan aldri godkjennes: én betaling gir aldri to godkjente ordrer", async () => {
  const ctx = setup();
  const one = await ctx.pay.createOrder("pdf");
  ctx.verifier.payments = [ctx.incoming(one)];
  assert.equal((await ctx.pay.checkOrder(one.orderId, { force: true })).status, "paid");
  const two = await ctx.pay.createOrder("pdf");
  await ctx.pay.claimTransaction(two.orderId, "a".repeat(64));
  const item = ctx.pay.manualReview().find((r) => r.orderId === two.orderId)!;
  assert.equal(item.reason, "duplicate_tx");
  assert.equal(item.approvable, false);
  await assert.rejects(ctx.pay.approveReview(item.reviewId, who), status(409));
  assert.equal(ctx.pay.getOrder(two.orderId).receipt, null);
  assert.equal((await ctx.pay.rejectReview(item.reviewId, who)).order!.status, "rejected");
  assert.equal(ctx.pay.getOrder(one.orderId).status, "paid");
});

test("duplikatpåstand mot en sak som ikke er betalt ennå: etter godkjenning er duplikatet fortsatt sperret", async () => {
  const ctx = setup();
  const { order, item } = await lateCase(ctx);
  const two = await ctx.pay.createOrder("pdf");
  await ctx.pay.claimTransaction(two.orderId, "a".repeat(64));
  const dup = ctx.pay.manualReview().find((r) => r.orderId === two.orderId)!;
  await assert.rejects(ctx.pay.approveReview(dup.reviewId, who), status(409));
  await ctx.pay.approveReview(item.reviewId, who);
  await assert.rejects(ctx.pay.approveReview(dup.reviewId, who), status(409));
  assert.equal(ctx.pay.getOrder(order.orderId).status, "paid");
  assert.equal(ctx.pay.getOrder(two.orderId).receipt, null);
  // Ordre to får en egen, gyldig betaling etterpå: den saken kan godkjennes.
  ctx.verifier.payments.push(ctx.incoming(ctx.pay.getOrder(two.orderId), { txHash: "c".repeat(64) }));
  await ctx.pay.checkOrder(two.orderId, { force: true });
  const own = ctx.pay.manualReview().find((r) => r.orderId === two.orderId && r.txHash === "c".repeat(64))!;
  assert.equal(own.approvable, true);
  assert.equal((await ctx.pay.approveReview(own.reviewId, who)).order.status, "paid");
});

test("tvetydig betaling uten referanse: bare den ene av to kandidater kan godkjennes", async () => {
  const ctx = setup();
  const one = await ctx.pay.createOrder("pdf");
  const two = await ctx.pay.createOrder("pdf");
  // Lik pris på begge, så samme beløp peker på to kandidater.
  ctx.store.commit({ order: { ...two, amountLovelace: one.amountLovelace }, expectedVersion: two.version });
  ctx.verifier.payments = [ctx.incoming(one, { messages: [] })];
  await ctx.pay.checkOrder(one.orderId, { force: true });
  await ctx.pay.claimTransaction(one.orderId, "a".repeat(64));
  await ctx.pay.claimTransaction(two.orderId, "a".repeat(64));
  const cases = ctx.pay.manualReview();
  assert.equal(cases.length, 2);
  const results = await Promise.allSettled(cases.map((c) => ctx.pay.approveReview(c.reviewId, who)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal([one, two].filter((o) => ctx.pay.getOrder(o.orderId).receipt).length, 1);
});

test("delbetaling og ukoblet betaling kan ikke godkjennes", async () => {
  const ctx = setup();
  const order = await ctx.pay.createOrder("pdf");
  ctx.verifier.payments = [ctx.incoming(order, { lovelace: 2_000_000n }), ctx.incoming(order, { txHash: "b".repeat(64), lovelace: 3_000_000n, messages: [] })];
  await ctx.pay.checkOrder(order.orderId, { force: true });
  for (const item of ctx.pay.manualReview()) {
    assert.equal(item.approvable, false);
    await assert.rejects(ctx.pay.approveReview(item.reviewId, who), status(409));
  }
  assert.equal(ctx.pay.manualReview().length, 2);
});

test("godkjenning sjekker kjeden på nytt: borte, ubekreftet eller nede gir ingen kvittering", async () => {
  const ctx = setup();
  const { order, item } = await lateCase(ctx);
  const [payment] = ctx.verifier.payments;
  ctx.verifier.payments = [];
  await assert.rejects(ctx.pay.approveReview(item.reviewId, who), status(409));
  ctx.verifier.payments = [{ ...payment!, confirmations: 1 }];
  await assert.rejects(ctx.pay.approveReview(item.reviewId, who), status(409));
  ctx.verifier.fail = true;
  await assert.rejects(ctx.pay.approveReview(item.reviewId, who), status(503));
  assert.equal(ctx.pay.getOrder(order.orderId).receipt, null);
  assert.equal(ctx.pay.decisions().length, 0);
});

test("overbetaling og manglende referanse kan godkjennes; ekstra betaling etterpå gir ny sak", async () => {
  const ctx = setup();
  const order = await ctx.pay.createOrder("pdf");
  ctx.verifier.payments = [ctx.incoming(order, { messages: [] })];
  await ctx.pay.checkOrder(order.orderId, { force: true });
  const [item] = ctx.pay.manualReview();
  assert.equal(item!.reason, "missing_reference");
  assert.equal((await ctx.pay.approveReview(item!.reviewId, who)).order.status, "paid");
  ctx.verifier.payments.push(ctx.incoming(order, { txHash: "b".repeat(64), lovelace: 5_000_000n }));
  await ctx.pay.checkOrder(order.orderId, { force: true });
  const [extra] = ctx.pay.manualReview();
  assert.equal(extra!.reason, "overpayment");
  assert.equal(extra!.approvable, false);
  await ctx.pay.rejectReview(extra!.reviewId, who);
  assert.equal(ctx.pay.getOrder(order.orderId).status, "paid");
});

for (const hours of [48, 10 * 24, 30 * 24]) {
  test("sen betaling " + hours + " t etter frist fanges opp av bakgrunnspolleren", async () => {
    const ctx = setup({ closedCheckIntervalMs: 0 });
    const order = await ctx.pay.createOrder("pdf");
    ctx.time.advance(900_000 + HOUR);
    assert.equal((await ctx.pay.checkOrder(order.orderId, { force: true })).status, "expired");
    ctx.time.advance(hours * HOUR);
    ctx.verifier.payments = [ctx.incoming(order)];
    ctx.pay.start(5);
    for (let i = 0; i < 200 && ctx.pay.getOrder(order.orderId).status !== "manual_review"; i++) await new Promise((r) => setTimeout(r, 5));
    await ctx.pay.stop();
    assert.equal(ctx.pay.getOrder(order.orderId).reviewReason, "late_payment");
    assert.equal(ctx.pay.getOrder(order.orderId).status, "manual_review");
  });
}

test("eksplisitt statussjekk etter 7 døgn og omstart finner sen betaling; overvåkingen stopper når saken er avgjort", () => temp(async (path) => {
  const a = new SqliteStore(path);
  const first = setup({ store: a });
  const order = await first.pay.createOrder("pdf");
  first.time.advance(2 * HOUR);
  await first.pay.checkOrder(order.orderId);
  a.close();
  first.time.advance(7 * 24 * HOUR);
  const b = new SqliteStore(path);
  const after = setup({ store: b, now: first.time.now });
  after.verifier.payments = [after.incoming(order)];
  assert.equal((await after.pay.checkOrder(order.orderId)).status, "manual_review");
  // Uavgjort sak overvåkes fortsatt.
  let calls = after.verifier.calls;
  first.time.advance(20 * 24 * HOUR);
  await after.pay.checkOrder(order.orderId);
  assert.ok(after.verifier.calls > calls);
  await after.pay.approveReview(after.pay.manualReview()[0]!.reviewId, who);
  first.time.advance(2 * 24 * HOUR);
  calls = after.verifier.calls;
  await after.pay.checkOrder(order.orderId);
  assert.equal(after.verifier.calls, calls);
  b.close();
}));

test("pollingen blir sjeldnere for gamle ordrer, og skannevinduet vokser ikke", async () => {
  const ctx = setup();
  const since: string[] = [];
  const read = ctx.verifier.incomingPayments.bind(ctx.verifier);
  ctx.verifier.incomingPayments = async (o: Order) => { since.push(o.createdAt); return read(o); };
  const order = await ctx.pay.createOrder("pdf");
  ctx.time.advance(2 * HOUR);
  await ctx.pay.checkOrder(order.orderId);
  const scans = async (advanceMs: number) => {
    ctx.time.advance(advanceMs);
    const before = since.length;
    ctx.pay.start(1);
    await new Promise((r) => setTimeout(r, 40));
    await ctx.pay.stop();
    return since.length - before;
  };
  assert.equal(await scans(6 * 60_000), 1); // under ett døgn: hvert 5. minutt
  assert.equal(await scans(2 * 24 * HOUR), 1);
  assert.equal(await scans(6 * 60_000), 0); // 1-7 døgn: hver time
  assert.equal(await scans(HOUR), 1);
  assert.equal(await scans(8 * 24 * HOUR), 1);
  assert.equal(await scans(HOUR), 0); // over en uke: hver 6. time
  assert.equal(await scans(6 * HOUR), 1);
  assert.ok(Date.parse(since.at(-1)!) > Date.parse(order.createdAt) + 24 * HOUR, since.at(-1));
});

test("HTTP: GET/approve/reject krever riktig token; fremmed opphav avvises", async () => {
  const ctx = setup();
  const { order, item } = await lateCase(ctx);
  const token = "selger-token-bare-i-testen";
  const handle = createAdaPayHandler(ctx.pay, { allowedOrigins: ["https://butikk.example"], authorizeReview: (req) => req.headers.authorization === "Bearer " + token });
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/manual-review";
  const post = (action: string, headers: Record<string, string> = {}) => fetch(base + "/" + item.reviewId + "/" + action, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(who) });
  const auth = { authorization: "Bearer " + token };
  try {
    for (const headers of [{}, { authorization: "Bearer feil" }, { authorization: token }] as Record<string, string>[]) {
      assert.equal((await fetch(base, { headers })).status, 401);
      assert.equal((await post("approve", headers)).status, 401);
      assert.equal((await post("reject", headers)).status, 401);
    }
    assert.equal((await post("approve", { ...auth, origin: "https://butikk.example" })).status, 403);
    assert.equal((await post("approve", { ...auth, "content-type": "text/plain" })).status, 415);
    assert.equal(ctx.pay.decisions().length, 0);
    const res = await post("approve", auth);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { order: Order }).order.orderId, order.orderId);
    assert.equal((await post("approve", auth)).status, 409);
    assert.equal((await post("reject", auth)).status, 409);
    const list = (await (await fetch(base, { headers: auth })).json()) as { items: unknown[]; decisions: unknown[] };
    assert.equal(list.items.length, 0);
    assert.equal(list.decisions.length, 1);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
