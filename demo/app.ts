import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AdaPay, AdaPayError, cachedRate, createAdaPayHandler, encodeBech32, KoiosVerifier, readBody, send, SqliteStore, verifyWebhookSignature, type Product, type RateProvider } from "../src/sdk/index.js";
import { SimulatedVerifier } from "../src/sdk/testing.js";

export const PRODUCTS: (Product & { description: string })[] = [
  { id: "stl-pakke", name: "3D-print STL-pakke", amountNok: 49, description: "Fem utskriftsklare filer til verksted og hjem." },
  { id: "pdf-guide", name: "PDF-guide", amountNok: 99, description: "Steg-for-steg-guide, lastes ned etter betaling." },
  { id: "bedriftsmal", name: "Komplett bedriftsmal", amountNok: 199, description: "Tilbud, kontrakt og sjekklister i én pakke." },
];

export interface DemoOptions {
  port?: number;
  host?: string;
  env?: Record<string, string | undefined>;
  rates?: RateProvider;
  blockMs?: number;
  /** Bare for tester: styrbar klokke. */
  now?: () => number;
}

export async function startDemo(options: DemoOptions = {}) {
  const env = options.env ?? process.env;
  const host = options.host ?? env.HOST ?? "127.0.0.1";
  const demo = env.DEMO_MODE !== "0";
  const clock = options.now ?? Date.now;
  if (demo && host !== "127.0.0.1" && host !== "localhost") throw new Error("DEMO_MODE kan bare kjøre på 127.0.0.1. Sett DEMO_MODE=0 for andre adresser.");
  if (!demo && (!env.RECIPIENT_ADDRESS || !env.WEBHOOK_SECRET || !env.WEBHOOK_URL)) throw new Error("Uten demo-modus må RECIPIENT_ADDRESS, WEBHOOK_URL og WEBHOOK_SECRET være satt");
  // Uten egen adresse lages en testnettadresse ingen har nøkkelen til. Bare for simulering.
  const placeholderAddress = !env.RECIPIENT_ADDRESS;
  const recipientAddress = env.RECIPIENT_ADDRESS ?? encodeBech32("addr_test", Buffer.concat([Buffer.from([0x60]), randomBytes(28)]));
  const secret = env.WEBHOOK_SECRET ?? randomBytes(32).toString("hex");
  const file = (p: string) => fileURLToPath(new URL("../" + p, import.meta.url));
  const readAsset = (path: string, type: string): [Buffer, string] => [readFileSync(file(path)), type + "; charset=utf-8"];
  // Uten demo-modus serveres bare API-et og widget-filen.
  const assets: Record<string, [Buffer, string]> = { "/ada-pay-widget.js": readAsset("dist/widget/ada-pay-widget.js", "text/javascript") };
  if (demo) Object.assign(assets, { "/": readAsset("demo/index.html", "text/html"), "/demo.css": readAsset("demo/demo.css", "text/css"), "/demo.js": readAsset("demo/demo.js", "text/javascript") });
  const koios = new KoiosVerifier({ baseUrl: env.KOIOS_URL, apiToken: env.KOIOS_API_TOKEN });
  const simulator = demo ? new SimulatedVerifier(koios, { blockMs: options.blockMs, now: options.now }) : undefined;
  const store = new SqliteStore(env.DB_PATH ?? file("data/ada-pay.db"));
  const log: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const simulated = new Map<string, string>();

  let server!: Server;
  let pay!: AdaPay;
  let api!: ReturnType<typeof createAdaPayHandler>;
  server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://local").pathname;
      if (await api(req, res)) return;
      const asset = assets[path];
      if (req.method === "GET" && asset) {
        return send(res, 200, asset[0], asset[1], { "content-security-policy": "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" });
      }
      if (demo && req.method === "GET" && path === "/demo/config") return send(res, 200, { products: PRODUCTS, placeholderAddress });
      if (demo && req.method === "GET" && path === "/demo/webhook-log") return send(res, 200, log);
      const sim = /^\/demo\/simulate\/(ord_[0-9a-f]{32})$/.exec(path);
      if (simulator && req.method === "POST" && sim) {
        // application/json tvinger frem CORS-preflight, så andre nettsider kan ikke trykke på knappen.
        if (req.headers["content-type"] !== "application/json") throw new AdaPayError(415, "Forventet application/json");
        const order = pay.getOrder(sim[1]!);
        const scenario = String((JSON.parse((await readBody(req)) || "{}") as { scenario?: unknown }).scenario ?? "exact");
        if (order.status === "paid") throw new AdaPayError(409, "Ordren er allerede betalt");
        const amount = BigInt(order.amountLovelace);
        const now = Math.floor(clock() / 1000);
        const afterExpiry = Math.floor(Date.parse(order.expiresAt) / 1000) + 1;
        if (scenario === "duplicate") {
          // Gjenbruker en simulert transaksjon som allerede tilhører en annen ordre.
          const original = store.list().reverse().find((o) => o.orderId !== order.orderId && o.simulated && o.txHash && store.claimedBy(o.txHash) === o.orderId);
          if (!original) throw new AdaPayError(409, "Gjør først en annen simulert betaling, så har vi en transaksjon å gjenbruke");
          await pay.claimTransaction(order.orderId, original.txHash!);
          return send(res, 200, { simulated: true, txHash: original.txHash });
        }
        const options = new Map<string, Parameters<typeof simulator.simulate>[1]>([
          ["exact", {}],
          ["underpaid", { lovelace: amount / 2n }],
          ["overpaid", { lovelace: amount + 5_000_000n }],
          ["late", { blockTime: Math.max(now, afterExpiry) }],
          ["missing_reference", { reference: false }],
        ]).get(scenario);
        if (!options) throw new AdaPayError(400, "Ukjent testtilfelle");
        if (scenario !== "late" && clock() > Date.parse(order.expiresAt)) throw new AdaPayError(409, "Fristen er ute. Bare sen betaling kan simuleres nå.");
        // Gjentatte klikk lager ikke flere transaksjoner.
        let txHash = simulated.get(order.orderId + scenario);
        if (!txHash) simulated.set(order.orderId + scenario, (txHash = simulator.simulate(order, options)));
        await pay.checkOrder(order.orderId, { force: true });
        return send(res, 200, { simulated: true, txHash });
      }
      if (demo && req.method === "POST" && path === "/demo/webhook") {
        const body = await readBody(req);
        const header = (name: string) => req.headers[name] as string | undefined;
        const verified = verifyWebhookSignature({ secret, body, signature: header("x-adapay-signature"), timestamp: header("x-adapay-timestamp"), now: options.now?.() });
        if (!verified) return send(res, 401, { error: "Ugyldig signatur" });
        const data = JSON.parse(body);
        if (!seen.has(data.deliveryId)) {
          seen.add(data.deliveryId);
          log.unshift({ receivedAt: new Date().toISOString(), event: data.event, orderId: data.order?.orderId ?? null, amountNok: data.order?.amountNok ?? null, reason: data.review?.reason ?? data.order?.reviewReason ?? null, txHash: data.review?.txHash ?? data.order?.txHash ?? null, deliveryId: data.deliveryId, simulated: data.simulated, verified });
          log.length = Math.min(log.length, 50);
        }
        return send(res, 200, { received: true });
      }
      send(res, 404, { error: "Fant ikke siden" });
    } catch (e) {
      const status = e instanceof AdaPayError ? e.status : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: status === 500 ? "Intern feil" : (e as Error).message });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? Number(env.PORT ?? 8796), host, resolve);
  });
  const address = server.address() as { port: number };
  const url = "http://" + host + ":" + address.port;
  pay = new AdaPay({
    products: PRODUCTS,
    store,
    verifier: simulator ?? koios,
    rates: options.rates ?? cachedRate(),
    recipientAddress,
    expiresInSeconds: Number(env.ORDER_TTL_SECONDS ?? 900),
    expiryGraceSeconds: Number(env.EXPIRY_GRACE_SECONDS ?? 120),
    minConfirmations: Number(env.MIN_CONFIRMATIONS ?? 3),
    checkIntervalMs: demo ? 1000 : 10_000,
    now: options.now,
    webhook: { url: env.WEBHOOK_URL ?? url + "/demo/webhook", secret },
  });
  const reviewToken = env.MANUAL_REVIEW_TOKEN;
  if (reviewToken && reviewToken.length < 16) throw new Error("MANUAL_REVIEW_TOKEN må ha minst 16 tegn");
  const digest = (v: string) => createHash("sha256").update(v).digest();
  const tokenOk = (header: string) => Boolean(reviewToken) && timingSafeEqual(digest(header), digest("Bearer " + reviewToken));
  api = createAdaPayHandler(pay, {
    allowedOrigins: env.ALLOWED_ORIGINS?.split(",").filter(Boolean),
    // Demo: uten token åpen bare for localhost (Host-sjekken stopper DNS-rebinding). Feil token avvises alltid.
    ordersPerMinute: env.ORDERS_PER_MINUTE ? Number(env.ORDERS_PER_MINUTE) : undefined,
    reviewRole: demo ? "demo" : "seller_token",
    authorizeReview: demo
      ? (req) => /^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? "") && (req.headers.authorization === undefined || tokenOk(req.headers.authorization))
      : reviewToken ? (req) => tokenOk(req.headers.authorization ?? "") : undefined,
  });
  pay.start(demo ? 3000 : 15_000);
  return {
    url,
    pay,
    /** Bare for tester: den lokale simuleringen. */
    simulator,
    async close() {
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      await pay.stop();
      store.close();
    },
  };
}
