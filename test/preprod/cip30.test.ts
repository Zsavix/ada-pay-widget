// EKTE protokollparametere og slot fra Koios Preprod. Lommeboken og UTxO-ene er SIMULERT;
// ingenting signeres med ekte nøkler eller sendes. Dette beviser ikke at kjeden godtar transaksjonen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addWitnesses, buildPayment, KOIOS_PREPROD, KoiosVerifier, PREPROD_SLOT_OFFSET } from "../../src/sdk/index.js";
import { inspect, mockWallet, recipientFor } from "../wallet-mock.js";

const koios = new KoiosVerifier({ apiToken: process.env.KOIOS_API_TOKEN });

test("[EKTE PREPROD] Koios: protokollparametere til CIP-30-byggeren", { timeout: 40_000 }, async () => {
  const params = await koios.protocolParams();
  assert.ok(params.minFeeA > 0 && params.minFeeB > 0 && params.coinsPerUtxoByte > 0 && params.maxTxSize >= 16_384);
  console.log("# ekte Preprod-parametere: " + JSON.stringify(params));
  const recipient = recipientFor(9);
  const mock = mockWallet();
  const built = buildPayment({ recipientAddress: recipient, amountLovelace: "76000000", reference: "AP-ABCDEF0123", expiresAt: new Date(Date.now() + 900_000).toISOString() }, mock.utxos, mock.changeAddress, params);
  inspect(addWitnesses(built, mock.sign(built.unsignedTx)), recipient, params);
});

test("[EKTE PREPROD] slot-beregningen (TTL) stemmer med kjedens tip", { timeout: 40_000 }, async () => {
  const res = await fetch(KOIOS_PREPROD + "/tip", { signal: AbortSignal.timeout(20_000) });
  const [tip] = (await res.json()) as { abs_slot: number; block_time: number }[];
  assert.equal(tip!.block_time - tip!.abs_slot, PREPROD_SLOT_OFFSET);
});
