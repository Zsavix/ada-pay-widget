import type { Order } from "./types.js";
import type { ProtocolParams } from "./cip30.js";

/** Én innbetaling til ordrens mottakeradresse. */
export interface IncomingPayment {
  txHash: string;
  lovelace: bigint;
  confirmations: number;
  /** Unix-tid i sekunder for blokken. */
  blockTime: number;
  /** Tekstlinjene i metadata 674 (CIP-20), tom liste hvis ingen. */
  messages: string[];
  simulated?: boolean;
}

/**
 * Eneste kontrakten mot kjeden. Koios er standard; Maestro eller egen Ogmios/Kupo
 * plugges inn ved å implementere disse to metodene.
 */
export interface PaymentVerifier {
  /** Alle innbetalinger til ordrens adresse med blokktid etter at ordren ble laget. Kaster ved feil - gjett aldri. */
  incomingPayments(order: Order): Promise<IncomingPayment[]>;
  /** Minste lovelace en utgang må ha for å kunne sendes. */
  minPaymentLovelace(): Promise<bigint>;
  /** Ferske gebyrparametere til CIP-30-betaling. Uten denne tilbys ikke lommebokbetaling. */
  protocolParams?(): Promise<ProtocolParams>;
}
