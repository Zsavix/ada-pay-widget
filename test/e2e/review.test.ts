// SIMULERT betaling i ekte Chrome: de fem avvikstilfellene. Ikke bevis for noe på Preprod.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { CHROME_ARGS, startDemo } from "./offline.js";

const CHROME = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
const SHOTS = fileURLToPath(new URL("../../demo-screenshots/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "adapay-e2e-review-"));
type Demo = Awaited<ReturnType<typeof startDemo>>;
let demo: Demo, shortLived: Demo, browser: Browser, context: BrowserContext | undefined;
let problems: string[] = [];

before(async () => {
  assert.ok(CHROME, "fant ingen Chrome - sett CHROME_PATH");
  mkdirSync(SHOTS, { recursive: true });
  demo = await startDemo({ port: 0, blockMs: 500, env: { DB_PATH: join(dir, "a.db"), ORDERS_PER_MINUTE: "200" } });
  // Egen server med 5 sekunders frist, så sen betaling skjer etter en ekte utløpstid.
  shortLived = await startDemo({ port: 0, blockMs: 500, env: { DB_PATH: join(dir, "b.db"), ORDER_TTL_SECONDS: "5", EXPIRY_GRACE_SECONDS: "1" } });
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: CHROME_ARGS });
});
after(async () => {
  await browser?.close();
  await demo?.close();
  await shortLived?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function open(app: Demo, width = 1280) {
  await context?.close();
  context = await browser.newContext({ viewport: { width, height: width < 500 ? 844 : 800 }, locale: "nb-NO", timezoneId: "Europe/Oslo" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  problems = [];
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") problems.push("console: " + m.text()); });
  page.on("request", (r) => { if (!/^(http:\/\/127\.0\.0\.1:|data:)/.test(r.url())) problems.push("ekstern forespørsel: " + r.url()); });
  await page.goto(app.url);
  return page;
}

const part = (page: Page, name: string) => page.locator("ada-pay-widget").locator('[data-part="' + name + '"]');

/** Kjøper og returnerer ordre-ID-en fra serverens svar. */
async function buy(page: Page, product = "pdf-guide") {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/orders") && r.request().method() === "POST"),
    page.locator('button[data-product="' + product + '"]').click(),
  ]);
  await part(page, "qr").waitFor();
  return ((await res.json()) as { orderId: string }).orderId;
}

async function simulateCase(page: Page, scenario: string) {
  await part(page, "cases").locator("summary").click();
  await part(page, "case-" + scenario).click();
}

/** Felles krav for alle fem: ikke paid, ingen kvittering, synlig i widget, kontrolliste og webhook. */
async function assertHeld(app: Demo, page: Page, orderId: string, status: string, reason: string, label: string, event: string) {
  await part(page, "review").waitFor();
  await part(page, "reason").filter({ hasText: label }).waitFor();
  assert.equal(await part(page, "state").getAttribute("data-status"), status);
  assert.doesNotMatch((await part(page, "state").textContent())!, /Betalt/);
  const tx = (await part(page, "tx").textContent())!;
  assert.match(tx, /^[0-9a-f]{64}$/);
  const entry = page.locator('#review-list li[data-order="' + orderId + '"][data-reason="' + reason + '"]');
  await entry.first().waitFor();
  assert.ok((await entry.first().textContent())!.includes(tx));
  await page.locator('#log li[data-order="' + orderId + '"]').filter({ hasText: event + " (" + reason + ")" }).first().waitFor();
  assert.equal(await page.locator('#log li[data-order="' + orderId + '"]').filter({ hasText: "order.paid" }).count(), 0);
  // Vent over flere pollinger og bekreftelser: statusen må bli stående.
  await page.waitForTimeout(2500);
  assert.equal(await part(page, "receipt").count(), 0);
  assert.equal((await page.request.get(app.url + "/api/orders/" + orderId + "/receipt")).status(), 409);
  const order = app.pay.getOrder(orderId);
  assert.deepEqual([order.status, order.reviewReason, order.receipt], [status, reason, null]);
  assert.ok(!app.pay.config.store.deliveries(orderId).some((d) => d.event === "order.paid"));
  const api = (await (await page.request.get(app.url + "/api/manual-review")).json()) as { items: { orderId: string | null; reason: string; txHash: string }[] };
  assert.ok(api.items.some((i) => i.orderId === orderId && i.reason === reason && i.txHash === tx));
  return tx;
}

const noOverflow = async (page: Page, width: number) => {
  const widest = await page.evaluate(() => {
    const all = [...document.querySelectorAll("*")].flatMap((e) => [e, ...(e.shadowRoot ? e.shadowRoot.querySelectorAll("*") : [])]);
    return Math.max(document.documentElement.scrollWidth, ...all.map((e) => Math.ceil(e.getBoundingClientRect().right)));
  });
  assert.ok(widest <= width, "horisontal overflow: " + widest + " > " + width);
};
const shot = (page: Page, name: string) => page.screenshot({ path: SHOTS + name, fullPage: true });

test("[SIMULERT] 1 underbetaling stoppes i nettleseren", { timeout: 90_000 }, async () => {
  const page = await open(demo);
  const id = await buy(page);
  await simulateCase(page, "underpaid");
  await assertHeld(demo, page, id, "underpaid", "underpayment", "Underbetaling", "order.underpaid");
  const missing = BigInt(demo.pay.getOrder(id).missingLovelace);
  assert.equal(missing, BigInt(demo.pay.getOrder(id).amountLovelace) - BigInt(demo.pay.getOrder(id).amountLovelace) / 2n);
  assert.match((await part(page, "missing").textContent())!, /^\d+\.\d{6} tADA$/);
  assert.equal(demo.pay.config.store.deliveries(id).length, 1);
  await shot(page, "avvik-1-underbetaling.png");
  assert.deepEqual(problems, []);
});

test("[SIMULERT] 2 overbetaling stoppes i nettleseren", { timeout: 90_000 }, async () => {
  const page = await open(demo);
  const id = await buy(page);
  await simulateCase(page, "overpaid");
  await assertHeld(demo, page, id, "manual_review", "overpayment", "Overbetaling", "order.manual_review");
  assert.equal(await part(page, "overpaid").textContent(), "5.000000 tADA");
  assert.equal(demo.pay.getOrder(id).overpaidLovelace, "5000000");
  await shot(page, "avvik-2-overbetaling.png");
  assert.deepEqual(problems, []);
});

test("[SIMULERT] 3 sen betaling etter ekte utløp stoppes i nettleseren (mobil)", { timeout: 90_000 }, async () => {
  const page = await open(shortLived, 390);
  const id = await buy(page);
  await part(page, "state").filter({ hasText: "Tilbudet er utløpt" }).waitFor();
  const res = await page.request.post(shortLived.url + "/demo/simulate/" + id, { headers: { "content-type": "application/json" }, data: { scenario: "late" } });
  assert.equal(res.status(), 200);
  await assertHeld(shortLived, page, id, "manual_review", "late_payment", "Sen betaling", "order.manual_review");
  const order = shortLived.pay.getOrder(id);
  assert.ok(Date.parse(order.paidAt!) > Date.parse(order.expiresAt));
  await part(page, "deadline").waitFor();
  await part(page, "paid-at").waitFor();
  await noOverflow(page, 390);
  await shot(page, "avvik-3-sen-betaling.png");
  assert.deepEqual(problems, []);
});

test("[SIMULERT] 4 manglende referanse stoppes i nettleseren", { timeout: 90_000 }, async () => {
  const page = await open(demo);
  const id = await buy(page);
  await simulateCase(page, "missing_reference");
  await assertHeld(demo, page, id, "manual_review", "missing_reference", "Mangler referanse", "order.manual_review");
  assert.equal(demo.pay.getOrder(id).paidLovelace, demo.pay.getOrder(id).amountLovelace, "riktig beløp er ikke nok");
  await shot(page, "avvik-4-mangler-referanse.png");
  assert.deepEqual(problems, []);
});

test("[SIMULERT] 5 samme transaksjon to ganger stoppes i nettleseren (mobil)", { timeout: 120_000 }, async () => {
  const page = await open(demo, 390);
  const first = await buy(page, "stl-pakke");
  await part(page, "simulate").click();
  await part(page, "state").filter({ hasText: "Betalt ✓" }).waitFor();
  const used = demo.pay.getOrder(first).txHash!;
  // a) kjøperen limer inn den brukte transaksjons-ID-en på en ny ordre
  const second = await buy(page, "pdf-guide");
  await part(page, "claim-box").locator("summary").click();
  await part(page, "claim-input").fill(used);
  await part(page, "claim").click();
  const tx = await assertHeld(demo, page, second, "manual_review", "duplicate_tx", "Transaksjonen er brukt før", "order.manual_review");
  assert.equal(tx, used);
  assert.equal(demo.pay.getOrder(second).claimedByOrderId, first);
  assert.match((await page.locator('#review-list li[data-order="' + second + '"]').textContent())!, new RegExp("Tilhører allerede: " + first));
  assert.equal(await page.locator("ada-pay-widget").evaluate((e, other) => e.shadowRoot!.textContent!.includes(other), first), false, "kjøper ser ikke andres ordre-ID");
  assert.equal(demo.pay.getOrder(first).status, "paid");
  await noOverflow(page, 390);
  await shot(page, "avvik-5-duplikat.png");
  // b) demoknappen gjør det samme på en tredje ordre
  const third = await buy(page, "bedriftsmal");
  await simulateCase(page, "duplicate");
  await assertHeld(demo, page, third, "manual_review", "duplicate_tx", "Transaksjonen er brukt før", "order.manual_review");
  assert.deepEqual(problems, []);
});
