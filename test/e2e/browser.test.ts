// Ekte headless Chrome (playwright-core, boksens Chrome) mot demo-serveren på tilfeldig port.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { verifyReceipt } from "../../src/sdk/index.js";
import { CHROME_ARGS, startDemo } from "./offline.js";

const CHROME = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
const SHOTS = fileURLToPath(new URL("../../demo-screenshots/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "adapay-e2e-"));

let demo: Awaited<ReturnType<typeof startDemo>>, shop: Server, shopUrl = "", browser: Browser;

before(async () => {
  assert.ok(CHROME, "fant ingen Chrome - sett CHROME_PATH");
  mkdirSync(SHOTS, { recursive: true });
  // Fremmed "nettbutikk" på et annet opphav med aggressiv CSS.
  shop = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><style>div,p,button,h2,a,svg,code{display:none!important;color:red!important;font-size:60px!important}#box{display:block!important}</style>" +
      "<div id=box><ada-pay-widget product-id=\"pdf-guide\"></ada-pay-widget></div><script src=\"" + demo.url + "/ada-pay-widget.js\"><\/script>");
  });
  await new Promise<void>((r) => shop.listen(0, "127.0.0.1", r));
  shopUrl = "http://127.0.0.1:" + (shop.address() as { port: number }).port;
  demo = await startDemo({ port: 0, blockMs: 1500, env: { DB_PATH: join(dir, "e2e.db"), ALLOWED_ORIGINS: shopUrl } });
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: CHROME_ARGS });
});
after(async () => {
  await browser?.close();
  await demo?.close();
  await new Promise<void>((r) => { shop.close(() => r()); shop.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

async function open(viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport, locale: "nb-NO", timezoneId: "Europe/Oslo", acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") problems.push("console: " + m.text()); });
  page.on("request", (r) => { if (!/^(http:\/\/127\.0\.0\.1:|blob:|data:)/.test(r.url())) problems.push("ekstern forespørsel: " + r.url()); });
  return { context, page, problems };
}

const noOverflow = async (page: Page, width: number) => {
  const widest = await page.evaluate(() => {
    const all = [...document.querySelectorAll("*")].flatMap((e) => [e, ...(e.shadowRoot ? e.shadowRoot.querySelectorAll("*") : [])]);
    return Math.max(document.documentElement.scrollWidth, ...all.map((e) => Math.ceil(e.getBoundingClientRect().right)));
  });
  assert.ok(widest <= width, "horisontal overflow: " + widest + " > " + width);
};

for (const [label, viewport, productId, nok] of [["desktop", { width: 1280, height: 800 }, "stl-pakke", "49 kr"], ["mobil", { width: 390, height: 844 }, "bedriftsmal", "199 kr"]] as const) {
  test(label + " " + viewport.width + "x" + viewport.height + ": kjøp, simulering, webhook og kvittering", { timeout: 120_000 }, async () => {
    const { context, page, problems } = await open(viewport);
    await page.goto(demo.url);
    await page.locator('button[data-product="' + productId + '"]').click();
    const widget = page.locator("ada-pay-widget");
    const part = (name: string) => widget.locator('[data-part="' + name + '"]');
    await part("qr").locator("svg path").waitFor();
    assert.equal(await widget.evaluate((e) => e.shadowRoot !== null && e.querySelector("*") === null), true);
    assert.equal(await part("nok").textContent(), nok);
    assert.match((await part("ada").textContent())!, /^= \d+\.\d{6} tADA$/);
    assert.match((await part("source").textContent())!, /1 ADA = .+ kr · SIMULERT testkurs · \d{1,2}\.\d{1,2}\.\d{4}/);
    assert.match((await part("address").textContent())!, /^addr_test1/);
    const first = (await part("countdown").textContent())!;
    assert.match(first, /^1[45]:\d\d$/);
    await page.waitForTimeout(1600);
    assert.notEqual(await part("countdown").textContent(), first);
    await noOverflow(page, viewport.width);
    await page.screenshot({ path: SHOTS + label + "-1-betaling.png", fullPage: true });

    // Statusoppslag gjennom KoiosVerifier mot den lokale falske Koios før simulering: ingen betaling.
    const status = await page.waitForResponse((r) => r.url().endsWith("/status"));
    const before = (await status.json()) as { status: string; verifierError?: string };
    assert.equal(before.status, "pending");
    assert.equal(before.verifierError, undefined, "Koios-oppslaget skal virke");
    assert.ok(demo.koiosRequests.includes("/address_txs"), "oppslaget skal gå til den falske Koios");

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await widget.getByRole("button", { name: "Kopier Beløp (tADA)" }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await part("amount").textContent());

    await part("simulate").click();
    await part("state").filter({ hasText: /Bekreftelser: \d av 3/ }).waitFor();
    await part("state").filter({ hasText: "Betalt ✓ (simulert)" }).waitFor();
    await part("verify").filter({ hasText: "Kvittering verifisert ✓" }).waitFor();

    const orderId = (await part("receipt").locator("a").first().getAttribute("href"))!.match(/ord_[0-9a-f]{32}/)![0];
    const entry = page.locator('#log li[data-order="' + orderId + '"]');
    await entry.filter({ hasText: "✓ Signatur verifisert" }).waitFor();
    assert.match((await entry.textContent())!, /order\.paid/);
    assert.equal(await page.locator('#log li[data-order="' + orderId + '"]').count(), 1);
    assert.equal(demo.pay.config.store.deliveries(orderId).length, 1);
    assert.equal(demo.pay.config.store.deliveries(orderId)[0]!.state, "delivered");

    const download = async (name: string) => {
      const [d] = await Promise.all([page.waitForEvent("download"), widget.getByRole("link", { name }).click()]);
      return { name: d.suggestedFilename(), text: readFileSync(await d.path(), "utf8") };
    };
    const jsonFile = await download("Last ned JSON");
    assert.match(jsonFile.name, /^KV-.+\.json$/);
    assert.ok(verifyReceipt(JSON.parse(jsonFile.text)));
    const htmlFile = await download("Last ned HTML");
    assert.match(htmlFile.name, /\.html$/);
    assert.match(htmlFile.text, /SIMULERT betaling/);
    await noOverflow(page, viewport.width);
    await page.screenshot({ path: SHOTS + label + "-2-kvittering.png", fullPage: true });
    assert.deepEqual(problems, []);
    await context.close();
  });
}

test("ett script-tag på fremmed nettsted: CORS virker og Shadow DOM tåler vertens CSS", { timeout: 60_000 }, async () => {
  const { context, page, problems } = await open({ width: 390, height: 844 });
  await page.goto(shopUrl);
  const widget = page.locator("ada-pay-widget");
  await widget.locator('[data-part="qr"] svg path').waitFor();
  assert.equal(await widget.locator('[data-part="nok"]').textContent(), "99 kr");
  const style = await widget.locator('[data-part="nok"]').evaluate((e) => { const s = getComputedStyle(e); return [s.display, s.fontSize, s.color]; });
  assert.deepEqual(style, ["block", "28px", "rgb(20, 33, 43)"]);
  assert.equal(await widget.locator('[data-part="simulate"]').count(), 0, "ingen simulering uten simulate-url");
  // mount() og opprydding: polling stopper når widgeten fjernes.
  let polls = 0;
  page.on("request", (r) => { if (r.url().endsWith("/status")) polls++; });
  await page.evaluate(() => {
    document.querySelector("ada-pay-widget")!.remove();
    (window as any).handle = (window as any).AdaPayWidget.mount("#box", { productId: "stl-pakke", pollMs: 300 });
  });
  await widget.locator('[data-part="nok"]').filter({ hasText: "49 kr" }).waitFor();
  for (let i = 0; i < 100 && polls < 2; i++) await page.waitForTimeout(100);
  assert.ok(polls >= 2, "widgeten poller");
  await page.evaluate(() => (window as any).handle.destroy());
  await page.waitForTimeout(200);
  const after = polls;
  await page.waitForTimeout(1200);
  assert.equal(polls, after);
  assert.deepEqual(problems, []);
  await context.close();
});
