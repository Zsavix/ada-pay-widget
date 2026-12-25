import type { Decision, Order, Refund, RefundEvent, RefundStatus, ReviewItem, WebhookDelivery } from "./types.js";

export interface Claim {
  txHash: string;
  /** Tom streng: registrert, men ikke koblet til noen ordre. */
  orderId: string;
}

export interface Commit {
  order?: Order;
  /** Versjonen endringen bygger på. Commit avvises hvis ordren er endret i mellomtiden. */
  expectedVersion?: number;
  /** Registrerte transaksjoner. En tx som tilhører en annen ordre får hele commit-en avvist. */
  claims?: Claim[];
  /** Lagres bare første gang (samme reviewId ignoreres). */
  reviews?: ReviewItem[];
  deliveries?: WebhookDelivery[];
  /** Avvises (hele commit-en) hvis noen av sakene allerede er lukket. */
  decision?: Decision;
  /** Ny refusjon (from: null) eller statusbytte fra oppgitt status. Låser innbetalingene mot ny refusjon. */
  refund?: { record: Refund; from: RefundStatus | null; at: string };
}

export const refundEvent = (r: Refund, at: string): RefundEvent => ({
  refundId: r.refundId, action: r.status, reviewId: r.reviewId, orderId: r.orderId, reviewer: r.reviewer, note: r.note, role: r.role,
  refundLovelace: r.refundLovelace, returnAddress: r.returnAddress, refundTxHash: r.refundTxHash, at,
});

export interface OrderStore {
  insert(order: Order): void;
  get(orderId: string): Order | undefined;
  list(): Order[];
  /** Atomisk: ordre, tx-krav og webhook-utboks lagres samlet eller ikke i det hele tatt. */
  commit(change: Commit): boolean;
  /** Ordren som har registrert transaksjonen, "" hvis den er ukoblet, undefined hvis ukjent. */
  claimedBy(txHash: string): string | undefined;
  reviews(): ReviewItem[];
  decisions(): Decision[];
  refunds(): Refund[];
  refundEvents(): RefundEvent[];
  /** Tidspunkt (ms) for siste vellykkede skanning av adressen. */
  cursor(address: string): number | undefined;
  setCursor(address: string, at: number): void;
  dueDeliveries(now: number): WebhookDelivery[];
  deliveries(orderId?: string): WebhookDelivery[];
  updateDelivery(delivery: WebhookDelivery): void;
  /** Tar en leveranse i en periode, så to prosesser ikke sender samtidig. */
  leaseDelivery(deliveryId: string, now: number, leaseMs: number): boolean;
  close(): void;
}

export class MemoryStore implements OrderStore {
  #orders = new Map<string, Order>();
  #claims = new Map<string, string>();
  #reviews = new Map<string, ReviewItem>();
  #deliveries = new Map<string, WebhookDelivery>();
  #decisions: Decision[] = [];
  #refunds = new Map<string, Refund>();
  #refundEvents: RefundEvent[] = [];
  #cursors = new Map<string, number>();
  insert(order: Order): void {
    if (this.#orders.has(order.orderId)) throw new Error("Ordren finnes allerede");
    this.#orders.set(order.orderId, structuredClone(order));
  }
  get(orderId: string): Order | undefined { return structuredClone(this.#orders.get(orderId)); }
  list(): Order[] { return structuredClone([...this.#orders.values()]); }
  commit({ order, expectedVersion, claims = [], reviews = [], deliveries = [], decision, refund }: Commit): boolean {
    const active = [...this.#refunds.values()].filter((r) => r.status !== "cancelled");
    if (decision?.action === "approved" && active.some((r) => r.sourceTxHashes.some((h) => decision.usedTxHashes.includes(h)))) return false;
    if (refund) {
      const { record, from } = refund;
      if (from === null ? this.#refunds.has(record.refundId) || active.some((r) => r.sourceTxHashes.some((h) => record.sourceTxHashes.includes(h))) : this.#refunds.get(record.refundId)?.status !== from) return false;
      if (record.refundTxHash && active.some((r) => r.refundId !== record.refundId && r.refundTxHash === record.refundTxHash)) return false;
    }
    if (decision && this.#decisions.some((d) => d.closedReviewIds.some((id) => decision.closedReviewIds.includes(id)))) return false;
    if (order && this.#orders.get(order.orderId)?.version !== expectedVersion) return false;
    if (claims.some((c) => ![undefined, "", c.orderId].includes(this.#claims.get(c.txHash)))) return false;
    if (order) this.#orders.set(order.orderId, structuredClone({ ...order, version: expectedVersion! + 1 }));
    for (const c of claims) this.#claims.set(c.txHash, c.orderId);
    if (decision) this.#decisions.push(structuredClone(decision));
    if (refund) {
      this.#refunds.set(refund.record.refundId, structuredClone(refund.record));
      this.#refundEvents.push(refundEvent(refund.record, refund.at));
    }
    for (const r of reviews) if (!this.#reviews.has(r.reviewId)) this.#reviews.set(r.reviewId, structuredClone(r));
    for (const d of deliveries) if (!this.#deliveries.has(d.deliveryId)) this.#deliveries.set(d.deliveryId, { ...d });
    return true;
  }
  claimedBy(txHash: string): string | undefined { return this.#claims.get(txHash); }
  reviews(): ReviewItem[] { return structuredClone([...this.#reviews.values()]); }
  decisions(): Decision[] { return structuredClone(this.#decisions); }
  refunds(): Refund[] { return structuredClone([...this.#refunds.values()]); }
  refundEvents(): RefundEvent[] { return structuredClone(this.#refundEvents); }
  cursor(address: string): number | undefined { return this.#cursors.get(address); }
  setCursor(address: string, at: number): void { this.#cursors.set(address, at); }
  dueDeliveries(now: number): WebhookDelivery[] { return this.deliveries().filter((d) => d.state === "queued" && d.nextAttemptAt <= now); }
  deliveries(orderId?: string): WebhookDelivery[] { return structuredClone([...this.#deliveries.values()].filter((d) => !orderId || d.orderId === orderId)); }
  updateDelivery(delivery: WebhookDelivery): void { this.#deliveries.set(delivery.deliveryId, { ...delivery }); }
  leaseDelivery(deliveryId: string, now: number, leaseMs: number): boolean {
    const d = this.#deliveries.get(deliveryId);
    if (!d || d.state !== "queued" || d.nextAttemptAt > now) return false;
    d.nextAttemptAt = now + leaseMs;
    return true;
  }
  close(): void {}
}
