export type OrderStatus = "pending" | "confirming" | "paid" | "underpaid" | "expired" | "manual_review" | "rejected" | "archived";
export type OrderEvent = "order.paid" | "order.expired" | "order.underpaid" | "order.manual_review" | "order.manual_review_rejected" | "order.refunded";
export type ReviewReason = "underpayment" | "overpayment" | "late_payment" | "missing_reference" | "duplicate_tx" | "split_payment" | "after_duplicate";

/** Én sak til manuell kontroll. Systemet godkjenner den aldri selv. */
export interface ReviewItem {
  reviewId: string;
  reason: ReviewReason;
  /** Alle avvik som ble funnet; reason er det viktigste. */
  reasons: ReviewReason[];
  /** Adressen betalingen kom inn på. */
  recipientAddress?: string;
  /** null når transaksjonen ikke kan kobles til noen ordre. */
  orderId: string | null;
  txHash: string;
  /** Lovelace i denne transaksjonen til mottakeradressen. */
  txLovelace: string;
  expectedLovelace: string | null;
  /** Sum mottatt på ordren. */
  receivedLovelace: string;
  missingLovelace: string;
  overpaidLovelace: string;
  expiresAt: string | null;
  /** Blokktid for transaksjonen. */
  paidAt: string;
  /** Ordren som først registrerte transaksjonen (bare ved duplicate_tx). */
  claimedByOrderId: string | null;
  /** true når kjøperen selv har oppgitt transaksjons-ID-en. Det er en påstand, ikke et bevis. */
  buyerClaim: boolean;
  detectedAt: string;
  simulated: boolean;
}

/** Selgers avgjørelse. Skrives én gang og endres aldri (revisjonslogg). */
export interface Decision {
  /** Saken som ble valgt. */
  reviewId: string;
  /** Alle saker avgjørelsen lukket; hver sak kan bare lukkes én gang. */
  closedReviewIds: string[];
  orderId: string | null;
  action: "approved" | "rejected";
  note: string;
  /** Navnet den som avgjorde selv oppga. */
  reviewer: string;
  /** Hvordan tilgangen ble gitt: delt selger-token eller lokal demo. */
  role: "seller_token" | "demo";
  decidedAt: string;
  originalReason: ReviewReason;
  txHash: string;
  /** Alle transaksjoner godkjenningen gjør opp (tom ved avvisning). */
  usedTxHashes: string[];
  expectedLovelace: string | null;
  receivedLovelace: string;
  simulated: boolean;
}

export type RefundStatus = "reserved" | "submitted" | "completed" | "cancelled";

/** Refusjon selger signerer selv. Serveren flytter aldri penger. */
export interface Refund {
  refundId: string;
  reviewId: string;
  /** Sakene refusjonen gjelder. */
  reviewIds: string[];
  orderId: string | null;
  /** Innbetalingene som er låst; hver kan bare refunderes én gang. */
  sourceTxHashes: string[];
  /** "excess": bare overskytende på en betalt ordre. "full": alt som er mottatt. */
  rule: "excess" | "full";
  receivedLovelace: string;
  refundLovelace: string;
  returnAddress: string;
  /** AP-REFUND-…, legges i metadata 674. */
  reference: string;
  reviewer: string;
  note: string;
  role: "seller_token" | "demo";
  status: RefundStatus;
  createdAt: string;
  /** TTL for refusjonstransaksjonen. */
  expiresAt: string;
  refundTxHash: string | null;
  completedAt: string | null;
  simulated: boolean;
}

/** Revisjonslogg for refusjoner: bare tillegg, aldri endring. */
export interface RefundEvent {
  refundId: string;
  action: RefundStatus;
  reviewId: string;
  orderId: string | null;
  reviewer: string;
  note: string;
  role: Refund["role"];
  refundLovelace: string;
  returnAddress: string;
  refundTxHash: string | null;
  at: string;
}

export interface Product {
  id: string;
  name: string;
  /** Pris i NOK, maks to desimaler. Settes alltid på serveren, aldri av nettleseren. */
  amountNok: number;
}

export interface RateQuote {
  /** NOK per 1 ADA som desimalstreng (eksakt, ingen flyttall i regningen). */
  adaNok: string;
  source: string;
  fetchedAt: string;
}

export interface Order {
  orderId: string;
  /** Kort referanse kjøper kan legge i transaksjonsmeldingen (metadata 674). */
  reference: string;
  productId: string;
  productName: string;
  amountNok: number;
  rate: RateQuote;
  /** Lovelace som heltallsstreng (1 ADA = 1 000 000 lovelace). */
  amountLovelace: string;
  recipientAddress: string;
  /** true når adressen bare brukes av denne ordren; da teller alle innbetalinger til den. */
  dedicatedAddress: boolean;
  network: "preprod";
  createdAt: string;
  expiresAt: string;
  minConfirmations: number;
  status: OrderStatus;
  txHash: string | null;
  confirmations: number;
  paidLovelace: string;
  reviewReason: ReviewReason | null;
  missingLovelace: string;
  overpaidLovelace: string;
  /** Blokktid for siste transaksjon som hører til ordren. */
  paidAt: string | null;
  /** Vises aldri til kjøper: ordre-ID gir tilgang til ordren. */
  claimedByOrderId: string | null;
  /** true bare når betalingen er en lokal simulering (testing-modulen). */
  simulated: boolean;
  /** Satt når selger har avgjort en kontrollsak på ordren. */
  resolution?: "approved" | "rejected";
  /** Satt når en gammel, ubetalt ordre ble tatt ut av den aktive køen. Sene betalinger fanges fortsatt. */
  archivedAt?: string;
  receipt: Receipt | null;
  webhookUrl: string | null;
  version: number;
}

export interface Receipt {
  receiptId: string;
  orderId: string;
  productName: string;
  merchantName: string;
  amountNok: number;
  adaNokRate: string;
  rateSource: string;
  rateFetchedAt: string;
  paidLovelace: string;
  txHash: string;
  confirmations: number;
  network: "preprod";
  simulated: boolean;
  issuedAt: string;
  /** Bare med når selger har godkjent etter manuell kontroll. */
  manualApproval?: { reviewId: string; reason: ReviewReason };
  sha256: string;
}

/** Ordren slik kjøperens nettleser får se den (uten webhook-adresse og intern versjon). */
export type PublicOrder = Omit<Order, "webhookUrl" | "version" | "claimedByOrderId"> & { paymentUri: string; serverTime: string };

export interface WebhookDelivery {
  deliveryId: string;
  orderId: string;
  event: OrderEvent;
  url: string;
  body: string;
  attempts: number;
  nextAttemptAt: number;
  state: "queued" | "delivered" | "failed";
  lastError: string | null;
}
