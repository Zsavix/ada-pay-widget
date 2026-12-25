import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Decision, Order, Refund, RefundEvent, ReviewItem, WebhookDelivery } from "./types.js";
import { refundEvent, type Commit, type OrderStore } from "./store.js";

export class SqliteStore implements OrderStore {
  #db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;" +
      "CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, version INTEGER NOT NULL, json TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS decisions(review_id TEXT PRIMARY KEY, json TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS closed_reviews(review_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS scan_cursors(address TEXT PRIMARY KEY, at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS refunds(id TEXT PRIMARY KEY, status TEXT NOT NULL, tx_hash TEXT UNIQUE, json TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS refund_locks(source_tx TEXT PRIMARY KEY, refund_id TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS refund_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, refund_id TEXT NOT NULL, json TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY, json TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS tx_claims(tx_hash TEXT PRIMARY KEY, order_id TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY, order_id TEXT NOT NULL, state TEXT NOT NULL, next_at INTEGER NOT NULL, json TEXT NOT NULL);");
  }
  insert(order: Order): void {
    this.#db.prepare("INSERT INTO orders(id, version, json) VALUES (?, ?, ?)").run(order.orderId, order.version, JSON.stringify(order));
  }
  get(orderId: string): Order | undefined {
    const row = this.#db.prepare("SELECT json FROM orders WHERE id = ?").get(orderId) as { json: string } | undefined;
    return row && (JSON.parse(row.json) as Order);
  }
  list(): Order[] {
    return (this.#db.prepare("SELECT json FROM orders ORDER BY rowid").all() as { json: string }[]).map((r) => JSON.parse(r.json) as Order);
  }
  commit({ order, expectedVersion, claims = [], reviews = [], deliveries = [], decision, refund }: Commit): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      let ok = true;
      if (order) {
        const next: Order = { ...order, version: expectedVersion! + 1 };
        ok = Number(this.#db.prepare("UPDATE orders SET version = ?, json = ? WHERE id = ? AND version = ?").run(next.version, JSON.stringify(next), order.orderId, expectedVersion!).changes) === 1;
      }
      for (const c of claims) {
        if (!ok) break;
        // Kan bare settes første gang, eller oppgraderes fra ukoblet ("").
        this.#db.prepare("INSERT INTO tx_claims(tx_hash, order_id) VALUES (?, ?) ON CONFLICT(tx_hash) DO UPDATE SET order_id = excluded.order_id WHERE tx_claims.order_id = ''").run(c.txHash, c.orderId);
        ok = this.claimedBy(c.txHash) === c.orderId;
      }
      // En innbetaling som er reservert eller refundert kan ikke samtidig godkjennes.
      if (decision?.action === "approved") ok &&= decision.usedTxHashes.every((h) => !this.#db.prepare("SELECT 1 FROM refund_locks WHERE source_tx = ?").get(h));
      if (ok && refund) {
        const { record: r, from, at } = refund;
        // En avbrutt refusjon frigir tx-hashen; hendelsesloggen beholder den.
        const txHash = r.status === "cancelled" ? null : r.refundTxHash;
        ok = Number((from === null
          ? this.#db.prepare("INSERT OR IGNORE INTO refunds(id, status, tx_hash, json) VALUES (?, ?, ?, ?)").run(r.refundId, r.status, txHash, JSON.stringify(r))
          : this.#db.prepare("UPDATE OR IGNORE refunds SET status = ?, tx_hash = ?, json = ? WHERE id = ? AND status = ?").run(r.status, txHash, JSON.stringify(r), r.refundId, from)).changes) === 1;
        // Primærnøkkelen på source_tx er selve vernet mot dobbel refusjon.
        if (from === null) for (const h of r.sourceTxHashes) ok &&= Number(this.#db.prepare("INSERT OR IGNORE INTO refund_locks(source_tx, refund_id) VALUES (?, ?)").run(h, r.refundId).changes) === 1;
        if (ok && r.status === "cancelled") this.#db.prepare("DELETE FROM refund_locks WHERE refund_id = ?").run(r.refundId);
        if (ok) this.#db.prepare("INSERT INTO refund_events(refund_id, json) VALUES (?, ?)").run(r.refundId, JSON.stringify(refundEvent(r, at)));
      }
      if (ok && decision) {
        // Primærnøkkelen gjør at en sak bare kan lukkes én gang, også på tvers av prosesser.
        for (const id of decision.closedReviewIds) ok &&= Number(this.#db.prepare("INSERT OR IGNORE INTO closed_reviews(review_id, decision_id) VALUES (?, ?)").run(id, decision.reviewId).changes) === 1;
        if (ok) this.#db.prepare("INSERT INTO decisions(review_id, json) VALUES (?, ?)").run(decision.reviewId, JSON.stringify(decision));
      }
      if (ok) {
        for (const r of reviews) this.#db.prepare("INSERT OR IGNORE INTO reviews(id, json) VALUES (?, ?)").run(r.reviewId, JSON.stringify(r));
        for (const d of deliveries) this.#db.prepare("INSERT OR IGNORE INTO deliveries(id, order_id, state, next_at, json) VALUES (?, ?, ?, ?, ?)").run(d.deliveryId, d.orderId, d.state, d.nextAttemptAt, JSON.stringify(d));
      }
      this.#db.exec(ok ? "COMMIT" : "ROLLBACK");
      return ok;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
  claimedBy(txHash: string): string | undefined {
    return (this.#db.prepare("SELECT order_id FROM tx_claims WHERE tx_hash = ?").get(txHash) as { order_id: string } | undefined)?.order_id;
  }
  reviews(): ReviewItem[] {
    return (this.#db.prepare("SELECT json FROM reviews ORDER BY rowid").all() as { json: string }[]).map((r) => JSON.parse(r.json) as ReviewItem);
  }
  decisions(): Decision[] {
    return (this.#db.prepare("SELECT json FROM decisions ORDER BY rowid").all() as { json: string }[]).map((r) => JSON.parse(r.json) as Decision);
  }
  refunds(): Refund[] {
    return (this.#db.prepare("SELECT json FROM refunds ORDER BY rowid").all() as { json: string }[]).map((r) => JSON.parse(r.json) as Refund);
  }
  refundEvents(): RefundEvent[] {
    return (this.#db.prepare("SELECT json FROM refund_events ORDER BY seq").all() as { json: string }[]).map((r) => JSON.parse(r.json) as RefundEvent);
  }
  cursor(address: string): number | undefined {
    return (this.#db.prepare("SELECT at FROM scan_cursors WHERE address = ?").get(address) as { at: number } | undefined)?.at;
  }
  setCursor(address: string, at: number): void {
    this.#db.prepare("INSERT INTO scan_cursors(address, at) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET at = excluded.at").run(address, at);
  }
  #rows(sql: string, ...args: (string | number)[]): WebhookDelivery[] {
    return (this.#db.prepare(sql).all(...args) as { json: string; next_at: number }[]).map((r) => ({ ...(JSON.parse(r.json) as WebhookDelivery), nextAttemptAt: r.next_at }));
  }
  dueDeliveries(now: number): WebhookDelivery[] {
    return this.#rows("SELECT json, next_at FROM deliveries WHERE state = 'queued' AND next_at <= ? ORDER BY next_at LIMIT 50", now);
  }
  deliveries(orderId?: string): WebhookDelivery[] {
    return orderId ? this.#rows("SELECT json, next_at FROM deliveries WHERE order_id = ? ORDER BY rowid", orderId) : this.#rows("SELECT json, next_at FROM deliveries ORDER BY rowid");
  }
  updateDelivery(d: WebhookDelivery): void {
    this.#db.prepare("UPDATE deliveries SET state = ?, next_at = ?, json = ? WHERE id = ?").run(d.state, d.nextAttemptAt, JSON.stringify(d), d.deliveryId);
  }
  leaseDelivery(deliveryId: string, now: number, leaseMs: number): boolean {
    return Number(this.#db.prepare("UPDATE deliveries SET next_at = ? WHERE id = ? AND state = 'queued' AND next_at <= ?").run(now + leaseMs, deliveryId, now).changes) === 1;
  }
  close(): void { this.#db.close(); }
}
