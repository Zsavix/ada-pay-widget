import { createHash } from "node:crypto";
import type { Order, ReviewItem, ReviewReason } from "./types.js";
import type { IncomingPayment } from "./verifier.js";

/** Klokkeavvik vi tåler mellom serveren og blokktiden. */
export const SKEW_SECONDS = 60;
const REFERENCE = /AP-[0-9A-F]{10}/g;

export const referencesIn = (p: IncomingPayment): string[] => [...new Set(p.messages.join("").toUpperCase().match(REFERENCE) ?? [])];

export interface Attribution {
  payment: IncomingPayment;
  /** Ordrene transaksjonen peker på. Tom liste: kan ikke kobles. */
  orderIds: string[];
  /** true bare når koblingen er entydig: ordrens egen referanse, eller egen adresse. */
  certain: boolean;
}

/** Hvilken ordre hører en innbetaling til? Beløp alene er aldri sikkert nok. */
export function attribute(payment: IncomingPayment, orders: Order[]): Attribution {
  const possible = orders.filter((o) => payment.blockTime >= Math.floor(Date.parse(o.createdAt) / 1000) - SKEW_SECONDS);
  const refs = referencesIn(payment);
  const referenced = possible.filter((o) => refs.includes(o.reference));
  const dedicated = possible.filter((o) => o.dedicatedAddress);
  if (dedicated.length) {
    const only = dedicated.length === 1 && refs.every((r) => r === dedicated[0]!.reference);
    return { payment, orderIds: dedicated.map((o) => o.orderId), certain: only };
  }
  if (refs.length) return { payment, orderIds: referenced.map((o) => o.orderId), certain: refs.length === 1 && referenced.length === 1 };
  // Uten referanse kan et eksakt, unikt beløp bare peke ut en kandidat for manuell kontroll.
  const exact = possible.filter((o) => o.status !== "paid" && o.status !== "rejected" && BigInt(o.amountLovelace) === payment.lovelace);
  return { payment, orderIds: exact.map((o) => o.orderId), certain: false };
}

export interface Evaluation {
  status: Order["status"];
  reason: ReviewReason | null;
  reasons: ReviewReason[];
  paidLovelace: bigint;
  missingLovelace: bigint;
  overpaidLovelace: bigint;
  confirmations: number;
  txHash: string | null;
  paidAt: string | null;
}

const PRIORITY: ReviewReason[] = ["duplicate_tx", "late_payment", "missing_reference", "overpayment", "underpayment", "split_payment", "after_duplicate"];
export const primaryReason = (reasons: ReviewReason[]): ReviewReason | null => PRIORITY.find((r) => reasons.includes(r)) ?? null;
export const isLate = (order: Order, p: IncomingPayment) => p.blockTime * 1000 > Date.parse(order.expiresAt);

/**
 * Ren funksjon: ordre + transaksjonene som peker på den + klokke -> ny tilstand.
 * Automatisk godkjenning krever nøyaktig én transaksjon, sikker kobling, eksakt beløp og blokk før fristen.
 * Alt annet går til manuell kontroll og kommer aldri tilbake til automatisk godkjenning.
 */
export function evaluate(order: Order, attributed: Attribution[], now: number, graceSeconds: number): Evaluation {
  const expiresAt = Date.parse(order.expiresAt);
  const required = BigInt(order.amountLovelace);
  const sorted = [...attributed].sort((a, b) => a.payment.blockTime - b.payment.blockTime);
  const last = sorted.at(-1)?.payment;
  const total = sorted.reduce((sum, a) => sum + a.payment.lovelace, 0n);
  const common = {
    paidLovelace: total,
    missingLovelace: total < required ? required - total : 0n,
    overpaidLovelace: total > required ? total - required : 0n,
    confirmations: sorted.length ? Math.min(...sorted.map((a) => a.payment.confirmations)) : 0,
    txHash: last?.txHash ?? null,
    paidAt: last ? new Date(last.blockTime * 1000).toISOString() : null,
  };
  if (!sorted.length) {
    const status = now > expiresAt + graceSeconds * 1000 ? "expired" : "pending";
    return { ...common, status, reason: null, reasons: [] };
  }
  const reasons: ReviewReason[] = [];
  // En betaling som først dukker opp etter at ordren er lukket, regnes også som sen.
  if (order.status === "expired" || order.status === "archived" || sorted.some((a) => isLate(order, a.payment))) reasons.push("late_payment");
  if (sorted.some((a) => !a.certain)) reasons.push("missing_reference");
  if (total > required) reasons.push("overpayment");
  if (total < required) reasons.push("underpayment");
  if (total === required && sorted.length > 1) reasons.push("split_payment");
  // En duplikatpåstand fra før skal ikke gjøre en senere, egen betaling til "duplikat".
  if (order.reviewReason && !reasons.length) reasons.push(order.reviewReason === "duplicate_tx" ? "after_duplicate" : order.reviewReason);
  const reason = primaryReason(reasons);
  if (reason) return { ...common, status: reason === "underpayment" ? "underpaid" : "manual_review", reason, reasons };
  return { ...common, status: common.confirmations >= order.minConfirmations ? "paid" : "confirming", reason: null, reasons };
}

export const reviewId = (orderId: string | null, txHash: string) => "rv_" + createHash("sha256").update((orderId ?? "") + ":" + txHash).digest("hex").slice(0, 24);

export function reviewItem(input: {
  order: Order | null;
  payment: { txHash: string; lovelace: bigint; blockTime: number; simulated?: boolean };
  reasons: ReviewReason[];
  received: bigint;
  now: number;
  claimedByOrderId?: string | null;
  buyerClaim?: boolean;
  recipientAddress?: string;
}): ReviewItem {
  const { order, payment, received } = input;
  const expected = order ? BigInt(order.amountLovelace) : null;
  return {
    reviewId: reviewId(order?.orderId ?? null, payment.txHash),
    reason: primaryReason(input.reasons)!,
    reasons: input.reasons,
    orderId: order?.orderId ?? null,
    recipientAddress: order?.recipientAddress ?? input.recipientAddress,
    txHash: payment.txHash,
    txLovelace: payment.lovelace.toString(),
    expectedLovelace: expected?.toString() ?? null,
    receivedLovelace: received.toString(),
    missingLovelace: expected !== null && received < expected ? (expected - received).toString() : "0",
    overpaidLovelace: expected !== null && received > expected ? (received - expected).toString() : "0",
    expiresAt: order?.expiresAt ?? null,
    paidAt: new Date(payment.blockTime * 1000).toISOString(),
    claimedByOrderId: input.claimedByOrderId ?? null,
    buyerClaim: input.buyerClaim ?? false,
    detectedAt: new Date(input.now).toISOString(),
    simulated: payment.simulated === true,
  };
}
