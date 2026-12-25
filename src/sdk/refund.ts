// Selgers refusjon fra egen CIP-30-lommebok. Ingen nøkler på serveren.
import { payWithWallet, type Cip30Wallet, type ProtocolParams } from "./cip30.js";

export interface PreparedRefund {
  refundLovelace: string;
  returnAddress: string;
  reference: string;
  expiresAt: string;
}

export interface RefundWithWalletOptions {
  wallet: Cip30Wallet;
  refund: PreparedRefund;
  protocolParams: () => Promise<ProtocolParams>;
  /** POST …/refund/confirm. Kalles før submitTx. */
  register: (txHash: string) => Promise<unknown>;
  /** POST …/refund/cancel. Kalles bare når ingenting kan være sendt. */
  cancel: (reason: string) => Promise<unknown>;
  now?: () => number;
}

export async function refundWithWallet({ wallet, refund, protocolParams, register, cancel, now }: RefundWithWalletOptions): Promise<{ txHash: string }> {
  let registered = false;
  try {
    const { txHash } = await payWithWallet({
      wallet,
      order: { recipientAddress: refund.returnAddress, amountLovelace: refund.refundLovelace, reference: refund.reference, expiresAt: refund.expiresAt },
      protocolParams,
      now,
      beforeSubmit: async (hash) => { await register(hash); registered = true; },
    });
    return { txHash };
  } catch (e) {
    // Etter registrering kan transaksjonen være sendt: da står låsen til kjeden har svart.
    if (!registered) await cancel((e as Error).message).catch(() => undefined);
    throw e;
  }
}
