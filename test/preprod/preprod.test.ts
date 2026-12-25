// EKTE: skrivebeskyttede kall mot Koios Preprod og kurskildene. Krever nett. Ingenting er simulert her.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cachedRate, coinGeckoRate, isPreprodAddress, KOIOS_PREPROD, KoiosVerifier, krakenEcbRate, type Order } from "../../src/sdk/index.js";

const koios = new KoiosVerifier({ apiToken: process.env.KOIOS_API_TOKEN });

async function json(path: string, body?: unknown): Promise<any> {
  const res = await fetch(KOIOS_PREPROD + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
  assert.equal(res.status, 200, path);
  return res.json();
}

test("[EKTE PREPROD] Koios: tip og protokollparametere", { timeout: 40_000 }, async () => {
  const tip = await koios.tip();
  assert.ok(tip.epoch_no > 0 && tip.block_height > 0);
  assert.ok(Math.abs(Date.now() / 1000 - tip.block_time) < 900, "tip er ferskt");
  const p = await koios.epochParams();
  assert.ok(p.epoch_no > 0 && p.min_fee_a > 0 && p.min_fee_b > 0 && Number(p.coins_per_utxo_size) > 0);
  const min = await koios.minPaymentLovelace();
  assert.ok(min > 500_000n && min < 5_000_000n);
});

test("[EKTE PREPROD] Koios: address_txs + tx_info finner en ekte, fersk betaling", { timeout: 60_000 }, async () => {
  const blocks = await json("/blocks?limit=20&tx_count=gt.0&select=hash,block_height");
  // Hopp over de nyeste blokkene så indeksen er ferdig.
  const hashes = await json("/block_txs", { _block_hashes: [blocks[3].hash] });
  const [info] = await json("/tx_info", { _tx_hashes: [hashes[0].tx_hash], _metadata: true });
  const output = info.outputs.find((o: any) => isPreprodAddress(o.payment_addr?.bech32 ?? ""));
  assert.ok(output, "fant en utgang til en Preprod-adresse");
  const address: string = output.payment_addr.bech32;
  const expected = info.outputs.filter((o: any) => o.payment_addr?.bech32 === address).reduce((s: bigint, o: any) => s + BigInt(o.value), 0n);
  const txs = await koios.addressTxs(address, info.block_height - 500);
  assert.ok(txs.some((t) => t.tx_hash === info.tx_hash));
  const order = { recipientAddress: address, createdAt: new Date((info.tx_timestamp - 1) * 1000).toISOString() } as Order;
  const mine = (await koios.incomingPayments(order)).find((p) => p.txHash === info.tx_hash);
  assert.ok(mine, "verifiseren fant transaksjonen");
  assert.equal(mine.lovelace, expected);
  assert.ok(mine.confirmations >= 1);
});

for (const [name, provider] of [["CoinGecko", coinGeckoRate()], ["Kraken x ECB", krakenEcbRate()], ["standardkjeden", cachedRate()]] as const) {
  test("[EKTE KURS] ADA/NOK: " + name, { timeout: 30_000 }, async () => {
    const q = await provider.getRate();
    const rate = Number(q.adaNok);
    assert.ok(Number.isFinite(rate) && rate > 0.01 && rate < 1000, q.adaNok);
    assert.ok(q.source.length > 5);
    assert.ok(Math.abs(Date.now() - Date.parse(q.fetchedAt)) < 60_000);
    console.log("# " + name + ": " + q.adaNok + " NOK/ADA, " + q.source + ", " + q.fetchedAt);
  });
}
