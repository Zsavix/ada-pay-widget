// EKTE Preprod-transaksjon, skrivebeskyttet: en fremmed betaling uten vår referanse skal aldri godkjenne noe.
// Dette beviser bare tilfelle 4 (mangler referanse) og 5 (samme tx to ganger) på ekte kjededata.
// Under-, over- og sen betaling krever at vi selv sender tADA, og er bare testet SIMULERT.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaPay, isPreprodAddress, KOIOS_PREPROD, KoiosVerifier, SqliteStore } from "../../src/sdk/index.js";

async function json(path: string, body?: unknown): Promise<any> {
  const res = await fetch(KOIOS_PREPROD + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
  assert.equal(res.status, 200, path);
  return res.json();
}

test("[EKTE PREPROD] fremmed tx uten referanse -> manuell kontroll; gjenbruk -> duplicate_tx også etter omstart", { timeout: 90_000 }, async () => {
  const blocks = await json("/blocks?limit=20&tx_count=gt.0&select=hash,block_height");
  const hashes = await json("/block_txs", { _block_hashes: [blocks[3].hash] });
  const [info] = await json("/tx_info", { _tx_hashes: [hashes[0].tx_hash], _metadata: true });
  const address: string = info.outputs.find((o: any) => isPreprodAddress(o.payment_addr?.bech32 ?? "")).payment_addr.bech32;
  const dir = mkdtempSync(join(tmpdir(), "adapay-preprod-"));
  const path = join(dir, "p.db");
  // Ordrene dateres til rett før den ekte blokken, så den faller innenfor ordrens levetid.
  let clock: number | undefined = (info.tx_timestamp - 1) * 1000;
  const open = () => new AdaPay({
    products: [{ id: "pdf", name: "PDF-guide", amountNok: 99 }],
    store: new SqliteStore(path),
    verifier: new KoiosVerifier({ apiToken: process.env.KOIOS_API_TOKEN }),
    // Fast testkurs: denne testen gjelder kjededata, ikke kurs.
    rates: { getRate: async () => ({ adaNok: "1.30000000", source: "fast testkurs", fetchedAt: new Date().toISOString() }) },
    recipientAddress: address,
    checkIntervalMs: 0,
    now: () => clock ?? Date.now(),
  });
  try {
    let pay = open();
    const a = await pay.createOrder("pdf");
    const b = await pay.createOrder("pdf");
    clock = undefined;
    await pay.checkOrder(a.orderId, { force: true });
    const seen = pay.manualReview().find((r) => r.txHash === info.tx_hash);
    assert.ok(seen, "den ekte transaksjonen ligger til manuell kontroll");
    assert.equal(seen.reason, "missing_reference");
    assert.equal(seen.simulated, false);
    const first = await pay.claimTransaction(a.orderId, info.tx_hash);
    assert.equal(first.status, "manual_review");
    assert.equal(first.receipt, null);
    await pay.stop();
    pay.config.store.close();

    pay = open();
    const second = await pay.claimTransaction(b.orderId, info.tx_hash);
    assert.deepEqual([second.status, second.reviewReason, second.claimedByOrderId, second.receipt], ["manual_review", "duplicate_tx", a.orderId, null]);
    assert.equal(second.simulated, false);
    console.log("# ekte Preprod-tx brukt i testen: " + info.tx_hash);
    pay.config.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
