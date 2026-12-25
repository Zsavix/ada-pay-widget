import { createHash } from "node:crypto";
import type { Order, Receipt } from "./types.js";
import { formatAda } from "./money.js";

export const MERCHANT_NAME = "ROSÅSEN AS — Testnett-demo";

/** JSON med sorterte nøkler, uten feltet sha256. */
function canonical(receipt: Omit<Receipt, "sha256"> | Receipt): string {
  const source = receipt as unknown as Record<string, unknown>;
  return JSON.stringify(Object.keys(source).filter((k) => k !== "sha256").sort().map((k) => [k, source[k]]));
}
const hash = (r: Omit<Receipt, "sha256"> | Receipt) => createHash("sha256").update(canonical(r)).digest("hex");

export function createReceipt(order: Order, issuedAt: string, merchantName = MERCHANT_NAME, manualApproval?: Receipt["manualApproval"]): Receipt {
  if (order.status !== "paid" || !order.txHash) throw new Error("Kvittering lages bare for betalte ordrer");
  const body: Omit<Receipt, "sha256"> = {
    receiptId: "KV-" + createHash("sha256").update(order.orderId).digest("hex").slice(0, 12).toUpperCase(),
    orderId: order.orderId,
    productName: order.productName,
    merchantName,
    amountNok: order.amountNok,
    adaNokRate: order.rate.adaNok,
    rateSource: order.rate.source,
    rateFetchedAt: order.rate.fetchedAt,
    paidLovelace: order.paidLovelace,
    txHash: order.txHash,
    confirmations: order.confirmations,
    network: "preprod",
    simulated: order.simulated,
    issuedAt,
    ...(manualApproval ? { manualApproval } : {}),
  };
  return { ...body, sha256: hash(body) };
}

/**
 * Sjekker at innholdet stemmer med hashen (oppdager endringer). En hash er ikke en signatur:
 * ekthet bekreftes mot selgers register (POST /api/receipts/verify) eller transaksjonen på kjeden.
 */
export function verifyReceipt(receipt: unknown): receipt is Receipt {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  const r = receipt as Receipt;
  return typeof r.sha256 === "string" && typeof r.receiptId === "string" && r.network === "preprod" && hash(r) === r.sha256;
}

const escape = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");

export function receiptHtml(r: Receipt): string {
  const rows: [string, string][] = [
    ["Kvitteringsnummer", r.receiptId],
    ["Ordre", r.orderId],
    ["Produkt", r.productName],
    ["Beløp", r.amountNok.toLocaleString("nb-NO", { minimumFractionDigits: 2 }) + " kr"],
    ["Betalt", formatAda(r.paidLovelace) + " tADA"],
    ["Kurs", r.adaNokRate + " NOK per ADA"],
    ["Kurskilde", r.rateSource + ", hentet " + r.rateFetchedAt],
    ["Transaksjon", r.txHash],
    ["Bekreftelser", String(r.confirmations)],
    ["Nettverk", "Cardano Preprod (testnett)"],
    ["Utstedt", new Date(r.issuedAt).toLocaleString("nb-NO", { timeZone: "Europe/Oslo" }) + " (norsk tid)"],
    ...(r.manualApproval ? [["Godkjenning", "Godkjent av selger etter manuell kontroll (" + r.manualApproval.reason + ")"] as [string, string]] : []),
    ["SHA-256", r.sha256],
  ];
  return "<!doctype html><html lang=\"nb\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Kvittering " + escape(r.receiptId) +
    "</title><style>body{font:14px/1.5 system-ui,sans-serif;max-width:680px;margin:24px auto;padding:0 16px;color:#111}h1{font-size:22px}table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;padding:6px 4px;border-bottom:1px solid #ddd}td{overflow-wrap:anywhere}.warn{border:2px solid #b45309;padding:10px;font-weight:600}</style>" +
    "<h1>Kvittering</h1><p><strong>" + escape(r.merchantName) + "</strong></p><p class=\"warn\">" +
    (r.simulated ? "SIMULERT betaling: ingen transaksjon er sendt på Cardano. Ikke et gyldig salgsdokument." : "Testnett: betalt med verdiløse test-ADA. Ikke et gyldig salgsdokument.") +
    "</p><table>" + rows.map(([k, v]) => "<tr><th>" + escape(k) + "</th><td>" + escape(v) + "</td></tr>").join("") + "</table></html>";
}
