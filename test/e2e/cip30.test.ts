// SIMULERT lommebok (window.cardano) i ekte Chrome. Transaksjonen bygges av widgeten, signeres av en
// minnenøkkel med CSL og leses med CSL. Den sendes IKKE til Preprod; demo-backend får den lokalt.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { CHROME_ARGS, startDemo } from "./offline.js";
import { verifyReceipt } from "../../src/sdk/index.js";
import { inspect, mockWallet } from "../wallet-mock.js";

const CHROME = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
const SHOTS = fileURLToPath(new URL("../../demo-screenshots/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "adapay-e2e-cip30-"));
let demo: Awaited<ReturnType<typeof startDemo>>, browser: Browser, context: BrowserContext | undefined;

before(async () => {
  assert.ok(CHROME, "fant ingen Chrome - sett CHROME_PATH");
  mkdirSync(SHOTS, { recursive: true });
  demo = await startDemo({ port: 0, blockMs: 500, env: { DB_PATH: join(dir, "c.db") } });
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: CHROME_ARGS });
});
after(async () => {
  await browser?.close();
  await demo?.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Options { networkId?: number; decline?: boolean; width?: number; wallet?: boolean }

async function open({ networkId = 0, decline = false, width = 1280, wallet = true }: Options = {}) {
  await context?.close();
  context = await browser.newContext({ viewport: { width, height: width < 500 ? 844 : 800 }, locale: "nb-NO", timezoneId: "Europe/Oslo" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") problems.push("console: " + m.text()); });
  page.on("request", (r) => { if (!/^(http:\/\/127\.0\.0\.1:|data:)/.test(r.url())) problems.push("ekstern forespørsel: " + r.url()); });
  const mock = mockWallet([20_000_000n, 1_000_000_000n, 3_000_000_000n]);
  const calls = { signed: 0, submitted: [] as string[] };
  if (wallet) {
    await page.exposeFunction("__mockSign", (tx: string) => { calls.signed++; return mock.sign(tx); });
    await page.exposeFunction("__mockSubmit", (tx: string, address: string) => {
      calls.submitted.push(tx);
      const read = inspect(tx, address);
      // Lokal erstatning for kjeden: bare det CSL leser ut av den innsendte CBOR-en.
      demo.simulator!.observe({ txHash: read.txHash, address, lovelace: read.paid, messages: read.message.msg });
      return read.txHash;
    });
    // Som ren tekst: tsx legger ellers hjelpekode i funksjonen som ikke finnes i nettleseren.
    await page.addInitScript(`{
      const data = ${JSON.stringify({ utxos: mock.utxos, change: mock.changeAddress, networkId, decline })};
      window.cardano = { mock: { name: "Testlommebok (simulert)", enable: async () => ({
        getNetworkId: async () => data.networkId,
        getUtxos: async () => data.utxos,
        getChangeAddress: async () => data.change,
        signTx: async (tx) => { if (data.decline) throw { code: 2, info: "User declined to sign" }; return window.__mockSign(tx); },
        submitTx: async (tx) => window.__mockSubmit(tx, window.__recipient),
      }) } };
    }`);
  }
  await page.goto(demo.url);
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/orders") && r.request().method() === "POST"),
    page.locator('button[data-product="pdf-guide"]').click(),
  ]);
  const order = (await res.json()) as { orderId: string; reference: string; amountLovelace: string; recipientAddress: string; expiresAt: string };
  const part = (name: string) => page.locator("ada-pay-widget").locator('[data-part="' + name + '"]');
  await part("qr").waitFor();
  await page.evaluate((a) => { (window as any).__recipient = a; }, order.recipientAddress);
  return { page, part, order, calls, problems };
}

test("[SIMULERT] CIP-30: CBOR med AP-referanse og eksakt beløp -> paid, kvittering og signert webhook", { timeout: 90_000 }, async () => {
  const { page, part, order, calls, problems } = await open();
  const button = part("wallet-pay");
  assert.equal(await button.textContent(), "Betal med Cardano-lommebok (CIP-30) — legger inn referansen " + order.reference + " automatisk");
  await page.screenshot({ path: SHOTS + "cip30-1-valg.png", fullPage: true });
  await button.click();
  await part("state").filter({ hasText: "Betalt ✓ (simulert)" }).waitFor();
  await part("verify").filter({ hasText: "Kvittering verifisert ✓" }).waitFor();
  assert.deepEqual([calls.signed, calls.submitted.length], [1, 1]);
  const tx = inspect(calls.submitted[0]!, order.recipientAddress);
  assert.deepEqual(tx.message, { msg: [order.reference] });
  assert.equal(tx.paid, BigInt(order.amountLovelace));
  const paid = demo.pay.getOrder(order.orderId);
  assert.deepEqual([paid.status, paid.txHash, paid.reviewReason], ["paid", tx.txHash, null]);
  assert.ok(verifyReceipt(paid.receipt));
  await page.locator('#log li[data-order="' + order.orderId + '"]').filter({ hasText: "✓ Signatur verifisert" }).filter({ hasText: "order.paid" }).waitFor();
  assert.equal(demo.pay.manualReview().filter((r) => r.orderId === order.orderId).length, 0);
  await page.screenshot({ path: SHOTS + "cip30-2-betalt.png", fullPage: true });
  assert.deepEqual(problems, []);
});

test("[SIMULERT] hovednettlommebok avvises; ingenting signeres eller sendes", { timeout: 90_000 }, async () => {
  const { page, part, order, calls, problems } = await open({ networkId: 1 });
  await part("wallet-pay").click();
  await part("wallet-note").filter({ hasText: "Lommeboken står på hovednett. Bytt til Preprod-testnett." }).waitFor();
  assert.deepEqual([calls.signed, calls.submitted.length], [0, 0]);
  assert.equal(await part("wallet-pay").isEnabled(), true);
  assert.equal(demo.pay.getOrder(order.orderId).status, "pending");
  await page.screenshot({ path: SHOTS + "cip30-3-hovednett.png", fullPage: true });
  assert.deepEqual(problems, []);
});

test("[SIMULERT] avslått signering gir norsk melding og kan prøves igjen", { timeout: 90_000 }, async () => {
  const { part, calls, problems } = await open({ decline: true });
  await part("wallet-pay").click();
  await part("wallet-note").filter({ hasText: "Du avslo signeringen. Ingenting er sendt." }).waitFor();
  assert.equal(calls.submitted.length, 0);
  assert.equal(await part("wallet-pay").isEnabled(), true);
  assert.deepEqual(problems, []);
});

test("[SIMULERT] uten lommebok: melding, og lenke/QR-begrensningen står ved begge (mobil)", { timeout: 90_000 }, async () => {
  const { page, part, order, problems } = await open({ wallet: false, width: 390 });
  await part("wallet-note").filter({ hasText: "Fant ingen CIP-30-lommebok" }).waitFor();
  assert.equal(await part("wallet-retry").isVisible(), false);
  for (const name of ["qr-limit", "link-limit"]) {
    assert.equal(await part(name).isVisible(), true);
    const text = (await part(name).textContent())!;
    assert.match(text, /tar IKKE med referansen/);
    assert.ok(text.includes(order.reference));
    assert.match(text, /manuell kontroll/);
  }
  const top = async (name: string) => (await part(name).boundingBox())!;
  const [wallet, warning, qr, link] = [await top("wallet-pay"), await top("qr-limit"), await top("qr"), await top("link-limit")];
  assert.ok(wallet.y < warning.y && warning.y + warning.height <= qr.y + 16 && qr.y < link.y, "lommebok først, advarsel rett ved QR og lenke");
  const widest = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, ...[...document.querySelector("ada-pay-widget")!.shadowRoot!.querySelectorAll("*")].map((e) => Math.ceil(e.getBoundingClientRect().right))));
  assert.ok(widest <= 390, "overflow " + widest);
  await page.screenshot({ path: SHOTS + "cip30-4-lenke-qr.png", fullPage: true });
  assert.deepEqual(problems, []);
});
