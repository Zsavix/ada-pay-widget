// Bare for demo og tester. Importer aldri dette i en ekte nettbutikk.
import { randomBytes } from "node:crypto";
import type { Order } from "./types.js";
import type { IncomingPayment, PaymentVerifier } from "./verifier.js";
import { SKEW_SECONDS } from "./review.js";
import type { ProtocolParams } from "./cip30.js";

export interface SimulateOptions {
  lovelace?: bigint;
  /** false: transaksjonen får ingen ordrereferanse. */
  reference?: boolean;
  /** Unix-sekunder. Standard: nå. */
  blockTime?: number;
}

/** Lokale, oppdiktede transaksjoner oppå en ekte verifiserer: én ekstra bekreftelse per blockMs. */
export class SimulatedVerifier implements PaymentVerifier {
  readonly #inner: PaymentVerifier;
  readonly #blockMs: number;
  readonly #now: () => number;
  #simulated: { txHash: string; address: string; at: number; blockTime: number; lovelace: bigint; messages: string[] }[] = [];
  constructor(inner: PaymentVerifier, options: { blockMs?: number; now?: () => number } = {}) {
    this.#inner = inner;
    this.#blockMs = options.blockMs ?? 3000;
    this.#now = options.now ?? Date.now;
  }
  simulate(order: Order, options: SimulateOptions = {}): string {
    const txHash = randomBytes(32).toString("hex");
    this.#simulated.push({ txHash, address: order.recipientAddress, at: this.#now(), blockTime: options.blockTime ?? Math.floor(this.#now() / 1000), lovelace: options.lovelace ?? BigInt(order.amountLovelace), messages: options.reference === false ? [] : [order.reference] });
    return txHash;
  }
  /** Registrerer en betaling testen selv har lest ut av en innsendt transaksjon. */
  observe(tx: { txHash: string; address: string; lovelace: bigint; messages: string[] }): void {
    this.#simulated.push({ ...tx, at: this.#now(), blockTime: Math.floor(this.#now() / 1000) });
  }
  protocolParams(): Promise<ProtocolParams> {
    if (!this.#inner.protocolParams) throw new Error("Verifisereren har ingen protokollparametere");
    return this.#inner.protocolParams();
  }
  async incomingPayments(order: Order): Promise<IncomingPayment[]> {
    const since = Math.floor(Date.parse(order.createdAt) / 1000) - SKEW_SECONDS;
    const mine = this.#simulated.filter((s) => s.address === order.recipientAddress && s.blockTime >= since);
    return [
      ...(await this.#inner.incomingPayments(order)),
      ...mine.map((s) => ({ txHash: s.txHash, lovelace: s.lovelace, confirmations: 1 + Math.floor((this.#now() - s.at) / this.#blockMs), blockTime: s.blockTime, messages: s.messages, simulated: true })),
    ];
  }
  minPaymentLovelace(): Promise<bigint> {
    return this.#inner.minPaymentLovelace();
  }
}
