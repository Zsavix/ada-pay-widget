// SIMULERT betaling og lommebok i ekte Chrome: selgers refusjon og sen betaling til en arkivert ordre.
// Refusjonstransaksjonen signeres av en minnenøkkel med CSL og sendes IKKE til Preprod.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { CHROME_ARGS, startDemo } from "./offline.js";
import { encodeBech32 } from "../../src/sdk/index.js";
import { inspect, mockWallet, recipientFor } from "../wallet-mock.js";

const CHROME = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
const SHOTS = fileURLToPath(new URL("../../demo-screenshots/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "adapay-e2e-ref-"));
const RETURN = recipientFor(9);
let demo: Awaited<ReturnType<typeof startDemo>>, browser: Browser, context: BrowserContext | undefined;
let offset = 0;

before(async () => {
  assert.ok(CHROME, "fant ingen Chrome - sett CHROME_PATH");
  mkdirSync(SHOTS, { recursive: true });
  demo = await startDemo({ port: 0, blockMs: 200, now: () => Date.now() + offset, env: { DB_PATH: join(dir, "a.db"), ORDERS_PER_MINUTE: "200" } });
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: CHROME_ARGS });
});
after(async () => {
  await browser?.close();
  await demo?.close();
  rmSync(dir, { recursive: true, force: true });
});

const part = (page: Page, name: string) => page.locator("ada-pay-widget").locator('[data-part="' + name + '"]');

async function open(width = 1280) {
  await context?.close();
  context = await browser.newContext({ viewport: { width, height: 844 }, locale: "nb-NO", timezoneId: "Europe/Oslo" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
  const mock = mockWallet([1_000_000_000n]);
  const wallet = { decline: false, submitted: [] as string[] };
  await page.exposeFunction("__mockSign", (tx: string) => (wallet.decline ? null : mock.sign(tx)));
  await page.exposeFunction("__mockSubmit", (tx: string) => {
    wallet.submitted.push(tx);
    const read = inspect(tx, RETURN);
    demo.simulator!.observe({ txHash: read.txHash, address: RETURN, lovelace: read.paid, messages: read.message.msg });
    return read.txHash;
  });
  await page.addInitScript(`{
    const data = ${JSON.stringify({ utxos: mock.utxos, change: mock.changeAddress })};
    window.cardano = { mock: { name: "Mock", enable: async () => ({
      getNetworkId: async () => 0,
      getUtxos: async () => data.utxos,
      getChangeAddress: async () => data.change,
      signTx: async (tx) => { const w = await window.__mockSign(tx); if (!w) throw { code: 2, info: "User declined to sign" }; return w; },
      submitTx: async (tx) => window.__mockSubmit(tx),
    }) } };
  }`);
  await page.goto(demo.url);
  return { page, wallet, problems };
}

async function buy(page: Page) {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/orders") && r.request().method() === "POST"),
    page.locator('button[data-product="pdf-guide"]').click(),
  ]);
  const order = (await res.json()) as { orderId: string; amountLovelace: string };
  await part(page, "qr").waitFor();
  return order;
}

async function fill(box: Locator, address?: string) {
  await box.locator('input[name="reviewer"]').fill("Seller");
  await box.locator('input[name="note"]').fill("Pengene sendes tilbake");
  if (address) await box.locator('input[name="returnAddress"]').fill(address);
}

const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const prepareAgain = (reviewId: string) => fetch(demo.url + "/api/manual-review/" + reviewId + "/refund/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reviewer: "D", note: "igjen", returnAddress: RETURN }) });

test("overbetaling: godkjenn, refunder det overskytende, webhook og dobbeltforsøk blokkert", { timeout: 90_000 }, async () => {
  const { page, wallet, problems } = await open();
  const order = await buy(page);
  await part(page, "cases").locator("summary").click();
  await part(page, "case-overpaid").click();
  const item = page.locator('#review-list li[data-order="' + order.orderId + '"]');
  await item.waitFor();
  await fill(item);
  await item.locator('button[data-action="approve"]').click();
  const closed = page.locator('#refundable-list li[data-order="' + order.orderId + '"]');
  await closed.waitFor();
  await fill(closed, RETURN);
  assert.equal(await closed.locator('button[data-action="refund"]').textContent(), "Refunder 5.000000 tADA");
  await closed.locator('button[data-action="refund"]').click();
  const done = page.locator('#refund-list li[data-order="' + order.orderId + '"][data-status="completed"]');
  await done.filter({ hasText: "(overskytende)" }).filter({ hasText: "AP-REFUND-" }).waitFor();
  await page.locator('#log li[data-order="' + order.orderId + '"]').filter({ hasText: "order.refunded" }).waitFor();
  assert.equal(wallet.submitted.length, 1);
  assert.equal(inspect(wallet.submitted[0]!, RETURN).paid, 5_000_000n);
  assert.equal(await closed.count(), 0);
  assert.equal(demo.pay.getOrder(order.orderId).status, "paid");
  assert.equal((await prepareAgain(demo.pay.refunds().at(-1)!.reviewId)).status, 409);
  assert.ok(await noOverflow(page));
  assert.deepEqual(problems, []);
  await page.screenshot({ path: SHOTS + "refusjon-overskytende.png", fullPage: true });
});

test("feilbetaling (mobil): hovednettadresse avvist, avslag frigir, deretter full refusjon", { timeout: 90_000 }, async () => {
  const { page, wallet, problems } = await open(390);
  const order = await buy(page);
  await part(page, "cases").locator("summary").click();
  await part(page, "case-missing_reference").click();
  const item = page.locator('#review-list li[data-order="' + order.orderId + '"]');
  await item.waitFor();
  const button = item.locator('button[data-action="refund"]');
  await fill(item, encodeBech32("addr", Buffer.concat([Buffer.from([0x61]), Buffer.alloc(28, 9)])));
  await button.click();
  await page.locator("#refund-result").filter({ hasText: "Hovednett avvises" }).waitFor();
  problems.length = 0; // 400 er forventet
  wallet.decline = true;
  await item.locator('input[name="returnAddress"]').fill(RETURN);
  await button.click();
  await page.locator("#refund-result").filter({ hasText: "avslo signeringen" }).waitFor();
  await page.locator('#refund-list li[data-order="' + order.orderId + '"][data-status="cancelled"]').waitFor();
  assert.equal(wallet.submitted.length, 0);
  wallet.decline = false;
  await button.click();
  await page.locator('#refund-list li[data-order="' + order.orderId + '"][data-status="completed"]').filter({ hasText: "(alt mottatt)" }).waitFor();
  await page.locator('#log li[data-order="' + order.orderId + '"]').filter({ hasText: "order.refunded" }).waitFor();
  await part(page, "state").filter({ hasText: "avvist" }).waitFor();
  assert.equal(await item.count(), 0);
  assert.equal(wallet.submitted.length, 1);
  assert.equal(inspect(wallet.submitted[0]!, RETURN).paid, BigInt(order.amountLovelace));
  assert.equal((await prepareAgain(demo.pay.refunds().at(-1)!.reviewId)).status, 409);
  assert.ok(await noOverflow(page));
  assert.deepEqual(problems, []);
  await page.screenshot({ path: SHOTS + "refusjon-mobil.png", fullPage: true });
});

test("arkivert ordre: ute av den aktive køen, men sen betaling etter 45 døgn går til manuell kontroll", { timeout: 90_000 }, async () => {
  const { page, problems } = await open();
  const order = await buy(page);
  offset += 45 * 86_400_000;
  await part(page, "state").filter({ hasText: "utløpt" }).waitFor();
  for (let i = 0; i < 100 && demo.pay.getOrder(order.orderId).status !== "archived"; i++) await page.waitForTimeout(200);
  assert.equal(demo.pay.getOrder(order.orderId).status, "archived");
  assert.ok(!demo.pay.activeOrders().some((o) => o.orderId === order.orderId));
  const sim = await page.request.post(demo.url + "/demo/simulate/" + order.orderId, { data: { scenario: "late" } });
  assert.equal(sim.status(), 200);
  await page.locator('#review-list li[data-order="' + order.orderId + '"][data-reason="late_payment"]').waitFor();
  const end = demo.pay.getOrder(order.orderId);
  assert.deepEqual([end.status, end.receipt], ["manual_review", null]);
  assert.deepEqual(problems, []);
  await page.screenshot({ path: SHOTS + "arkivert-sen-betaling.png", fullPage: true });
});
