// SIMULERT betaling i ekte Chrome: selgers godkjenn/avvis og sen betaling etter mer enn 24 timer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { CHROME_ARGS, startDemo } from "./offline.js";

const CHROME = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
const SHOTS = fileURLToPath(new URL("../../demo-screenshots/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "adapay-e2e-dec-"));
let demo: Awaited<ReturnType<typeof startDemo>>, browser: Browser;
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

/** Kjøper, lar 48 timer gå og sender deretter en simulert betaling. */
async function lateOrder(width: number) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, locale: "nb-NO", timezoneId: "Europe/Oslo" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
  await page.goto(demo.url);
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/orders") && r.request().method() === "POST"),
    page.locator('button[data-product="pdf-guide"]').click(),
  ]);
  const { orderId } = (await res.json()) as { orderId: string };
  await part(page, "qr").waitFor();
  offset += 48 * 3_600_000;
  await part(page, "state").filter({ hasText: "utløpt" }).waitFor();
  const sim = await page.request.post(demo.url + "/demo/simulate/" + orderId, { data: { scenario: "late" } });
  assert.equal(sim.status(), 200);
  const item = page.locator('#review-list li[data-order="' + orderId + '"][data-reason="late_payment"]');
  await item.waitFor();
  return { context, page, orderId, item, problems };
}

async function fill(page: Page, item: ReturnType<Page["locator"]>, note: string) {
  await item.locator('input[name="reviewer"]').fill("Seller");
  await item.locator('input[name="note"]').fill(note);
  // Feltene skal overleve at siden poller videre.
  await page.waitForTimeout(1800);
  assert.equal(await item.locator('input[name="note"]').inputValue(), note);
}

const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("godkjenn: sen betaling etter 48 t → kvittering og revisjonslogg", async () => {
  const { context, page, orderId, item, problems } = await lateOrder(1280);
  await item.locator('button[data-action="approve"]').click();
  await page.locator("#review-result").filter({ hasText: "ikke lagret: reviewer må oppgis" }).waitFor();
  problems.length = 0; // 400 uten navn og begrunnelse er forventet
  await fill(page, item, "Kunden har betalt, leveres");
  await item.locator('button[data-action="approve"]').click();
  await page.locator("#review-result").filter({ hasText: "Godkjent ✓ Kvittering" }).waitFor();
  await part(page, "receipt").waitFor();
  await part(page, "verify").filter({ hasText: "Kvittering verifisert" }).waitFor();
  assert.equal(await part(page, "state").getAttribute("data-status"), "paid");
  const entry = page.locator('#history-list li[data-order="' + orderId + '"][data-action="approved"]');
  await entry.filter({ hasText: "Kunden har betalt, leveres" }).waitFor();
  assert.equal(await item.count(), 0);
  await page.locator('#log li[data-order="' + orderId + '"]').filter({ hasText: "order.paid" }).waitFor();
  assert.ok(await noOverflow(page));
  assert.deepEqual(problems, []);
  await page.screenshot({ path: SHOTS + "godkjenn.png", fullPage: true });
  await context.close();
});

test("avvis (mobil): sak lukkes uten kvittering og logges", async () => {
  const { context, page, orderId, item, problems } = await lateOrder(390);
  await fill(page, item, "Refunderes utenfor systemet");
  assert.ok(await noOverflow(page));
  await item.locator('button[data-action="reject"]').click();
  await page.locator("#review-result").filter({ hasText: "Avvist" }).waitFor();
  await part(page, "state").filter({ hasText: "avvist" }).waitFor();
  assert.equal(await part(page, "receipt").count(), 0);
  assert.equal((await page.request.get(demo.url + "/api/orders/" + orderId + "/receipt")).status(), 409);
  await page.locator('#history-list li[data-order="' + orderId + '"][data-action="rejected"]').filter({ hasText: "Refunderes utenfor systemet" }).waitFor();
  assert.equal(await item.count(), 0);
  await page.locator('#log li[data-order="' + orderId + '"]').filter({ hasText: "order.manual_review_rejected" }).waitFor();
  assert.ok(await noOverflow(page));
  assert.deepEqual(problems, []);
  await page.screenshot({ path: SHOTS + "avvis.png", fullPage: true });
  await context.close();
});

test("demo: feil token avvises selv på localhost", async () => {
  const res = await fetch(demo.url + "/api/manual-review", { headers: { authorization: "Bearer feil-token-fra-testen" } });
  assert.equal(res.status, 401);
});
