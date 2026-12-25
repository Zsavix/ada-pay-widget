import type { IncomingMessage, ServerResponse } from "node:http";
import { AdaPay, AdaPayError } from "./service.js";
import { receiptHtml, verifyReceipt } from "./receipt.js";

export interface HandlerOptions {
  /** Nettsteder som får bruke widgeten mot denne serveren. Samme opphav trenger ingen oppføring. */
  allowedOrigins?: string[];
  /** Maks nye ordrer per IP per minutt. */
  ordersPerMinute?: number;
  /** Hvem som får se GET /api/manual-review. Uten denne finnes ikke endepunktet. */
  authorizeReview?: (req: IncomingMessage) => boolean;
  /** Rollen som skrives i revisjonsloggen. */
  reviewRole?: "seller_token" | "demo";
}

export function send(res: ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8", extra: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", ...extra });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

export async function readBody(req: IncomingMessage, limit = 16_384): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new AdaPayError(413, "For stor forespørsel");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new AdaPayError(415, "Forventet application/json");
  try {
    const value = JSON.parse(await readBody(req));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (e) {
    if (e instanceof AdaPayError) throw e;
  }
  throw new AdaPayError(400, "Ugyldig JSON");
}

/** Returnerer true når forespørselen var til /api/ og er besvart. */
export function createAdaPayHandler(pay: AdaPay, options: HandlerOptions = {}) {
  const limit = options.ordersPerMinute ?? 20;
  const hits = new Map<string, { since: number; count: number }>();
  function throttle(key: string, message: string): void {
    const now = Date.now();
    let hit = hits.get(key);
    if (!hit || now - hit.since > 60_000) hits.set(key, (hit = { since: now, count: 0 }));
    if (++hit.count > limit) throw new AdaPayError(429, message);
  }
  function authorizeSeller(req: IncomingMessage, origin: string | undefined): void {
    if (!options.authorizeReview) throw new AdaPayError(404, "Ukjent endepunkt");
    if (!options.authorizeReview(req)) throw new AdaPayError(401, "Mangler tilgang");
    // En annen nettside skal ikke kunne avgjøre saker eller refundere gjennom selgerens nettleser.
    if (origin && new URL(origin === "null" ? "http://null.invalid" : origin).host !== req.headers.host) throw new AdaPayError(403, "Fremmed opphav");
  }
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (!path.startsWith("/api/")) return false;
    const origin = req.headers.origin;
    // Kontrollkøen er selgerens: aldri CORS.
    if (origin && !path.startsWith("/api/manual-review") && options.allowedOrigins?.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
    }
    try {
      const decide = /^\/api\/manual-review\/(rv_[0-9a-f]{24})\/(approve|reject)$/.exec(path);
      const refundRoute = /^\/api\/manual-review\/(rv_[0-9a-f]{24})\/refund\/(prepare|confirm|cancel)$/.exec(path);
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });
        res.end();
      } else if (req.method === "GET" && path === "/api/protocol-params") {
        const verifier = pay.config.verifier;
        if (!verifier.protocolParams) throw new AdaPayError(404, "Ukjent endepunkt");
        let params;
        try {
          params = await verifier.protocolParams();
        } catch (e) {
          console.error("AdaPay protokollparametere feilet:", (e as Error).message);
          throw new AdaPayError(503, "Får ikke hentet gebyrparametere akkurat nå. Prøv igjen.");
        }
        send(res, 200, { network: "preprod", ...params });
      } else if (req.method === "GET" && path === "/api/manual-review") {
        if (!options.authorizeReview) throw new AdaPayError(404, "Ukjent endepunkt");
        if (!options.authorizeReview(req)) throw new AdaPayError(401, "Mangler tilgang");
        send(res, 200, { items: pay.manualReview(), decisions: pay.decisions(), refundable: pay.refundableClosed(), refunds: pay.refunds() });
      } else if (req.method === "POST" && refundRoute) {
        authorizeSeller(req, origin);
        const [, reviewId, step] = refundRoute as unknown as [string, string, string];
        const body = await readJson(req);
        const input = { reviewer: String(body.reviewer ?? ""), note: String(body.note ?? ""), role: options.reviewRole ?? "seller_token" };
        const refundId = String(body.refundId ?? "");
        if (step === "prepare") send(res, 201, await pay.prepareRefund(reviewId, { ...input, returnAddress: String(body.returnAddress ?? "") }));
        else if (step === "confirm") send(res, 200, await pay.registerRefund(reviewId, refundId, String(body.refundTxHash ?? "")));
        else send(res, 200, await pay.cancelRefund(reviewId, refundId, input));
      } else if (req.method === "POST" && decide) {
        authorizeSeller(req, origin);
        const body = await readJson(req);
        const input = { reviewer: String(body.reviewer ?? ""), note: String(body.note ?? ""), role: options.reviewRole ?? "seller_token" };
        send(res, 200, decide[2] === "approve" ? await pay.approveReview(decide[1]!, input) : await pay.rejectReview(decide[1]!, input));
      } else if (req.method === "POST" && /^\/api\/orders\/ord_[0-9a-f]{32}\/claim$/.test(path)) {
        throttle("claim:" + req.socket.remoteAddress, "For mange forsøk. Vent litt.");
        const body = await readJson(req);
        send(res, 200, pay.publicOrder(await pay.claimTransaction(path.split("/")[3]!, String(body.txHash ?? ""))));
      } else if (req.method === "POST" && path === "/api/orders") {
        throttle("order:" + req.socket.remoteAddress, "For mange nye ordrer. Vent litt.");
        const body = await readJson(req);
        send(res, 201, pay.publicOrder(await pay.createOrder(String(body.productId ?? ""))));
      } else if (req.method === "POST" && path === "/api/receipts/verify") {
        const receipt = await readJson(req);
        const hashOk = verifyReceipt(receipt);
        const known = hashOk ? pay.config.store.get(receipt.orderId)?.receipt?.sha256 === receipt.sha256 : false;
        send(res, 200, { valid: hashOk && known, hashOk, issuedByMerchant: known });
      } else {
        const m = /^\/api\/orders\/(ord_[0-9a-f]{32})(\/status|\/receipt|\/receipt\.html)?$/.exec(path);
        if (req.method !== "GET" || !m) throw new AdaPayError(404, "Ukjent endepunkt");
        const [, orderId, part] = m as unknown as [string, string, string | undefined];
        if (part === "/receipt" || part === "/receipt.html") {
          const receipt = pay.getOrder(orderId).receipt;
          if (!receipt) throw new AdaPayError(409, "Ordren er ikke betalt");
          const download = new URL(req.url!, "http://local").searchParams.has("download");
          const headers: Record<string, string> = download ? { "content-disposition": "attachment; filename=\"" + receipt.receiptId + (part === "/receipt" ? ".json" : ".html") + "\"" } : {};
          if (part === "/receipt") send(res, 200, receipt, undefined, headers);
          else send(res, 200, receiptHtml(receipt), "text/html; charset=utf-8", { ...headers, "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
        } else if (part === "/status") {
          let order, verifierError;
          try {
            order = await pay.checkOrder(orderId);
          } catch (e) {
            if (e instanceof AdaPayError) throw e;
            console.error("AdaPay verifisering feilet:", (e as Error).message);
            order = pay.getOrder(orderId);
            verifierError = "Får ikke sjekket kjeden akkurat nå. Prøver igjen.";
          }
          send(res, 200, { ...pay.publicOrder(order), verifierError });
        } else {
          send(res, 200, pay.publicOrder(pay.getOrder(orderId)));
        }
      }
    } catch (e) {
      const status = e instanceof AdaPayError ? e.status : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: status === 500 ? "Intern feil" : (e as Error).message });
    }
    return true;
  };
}
