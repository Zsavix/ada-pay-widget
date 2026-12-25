import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KoiosVerifier, messagesFrom, parseTxInfo, type KoiosTxInfo, type Order } from "../../src/sdk/index.js";
import { SimulatedVerifier } from "../../src/sdk/testing.js";
import { ADDRESS, FakeVerifier, setup } from "../helpers.js";

// Formen på et svar fra Koios Preprod (bare feltene vi bruker). Adresser og hasher er byttet ut med oppdiktede.
const fixture = JSON.parse(readFileSync(new URL("../fixtures/koios-tx-info.json", import.meta.url), "utf8")) as KoiosTxInfo[];
const tx = fixture[0]!;
const address = tx.outputs[0]!.payment_addr!.bech32;

test("parser summerer bare utganger til mottakeren og teller bekreftelser", () => {
  const [p] = parseTxInfo(fixture, address, tx.block_height! + 2);
  assert.equal(p!.lovelace, BigInt(tx.outputs[0]!.value));
  assert.equal(p!.confirmations, 3);
  assert.equal(p!.blockTime, tx.tx_timestamp);
  assert.deepEqual(parseTxInfo(fixture, ADDRESS, 1), []);
  const doubled = [{ ...tx, outputs: [tx.outputs[0]!, tx.outputs[0]!] }];
  assert.equal(parseTxInfo(doubled, address, tx.block_height!)[0]!.lovelace, 2n * BigInt(tx.outputs[0]!.value));
  assert.throws(() => parseTxInfo([{ ...tx, outputs: [{ ...tx.outputs[0]!, value: "1.5" }] }], address, 1));
});

test("metadata 674 leses i begge formater", () => {
  assert.deepEqual(messagesFrom({ "674": { msg: ["AP-1", "to"] } }), ["AP-1", "to"]);
  assert.deepEqual(messagesFrom({ "1667": { msg: "AP-2" } }), ["AP-2"]);
  assert.deepEqual(messagesFrom([{ key: "674", json: { msg: ["x"] } }]), ["x"]);
  for (const none of [null, undefined, {}, { "674": {} }, { "721": { msg: ["y"] } }]) assert.deepEqual(messagesFrom(none), []);
});

function mock(change: (path: string, body: any) => unknown = () => undefined) {
  const calls: { path: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    const answer = change(path, body) ?? {
      "/tip": [{ block_height: tx.block_height! + 4, epoch_no: 333, block_time: tx.tx_timestamp + 80 }],
      "/epoch_params": [{ epoch_no: 333, min_fee_a: 44, min_fee_b: 155381, coins_per_utxo_size: "4310" }],
      "/address_txs": [{ tx_hash: tx.tx_hash, block_height: tx.block_height, block_time: tx.tx_timestamp }, { tx_hash: "0".repeat(64), block_height: 1, block_time: 1 }],
      "/tx_info": fixture,
    }[path];
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer));
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const order = { recipientAddress: address, createdAt: new Date((tx.tx_timestamp - 30) * 1000).toISOString() } as Order;

test("verifiseren bruker tip, address_txs og tx_info og deler cache", async () => {
  const { calls, fetchImpl } = mock();
  const koios = new KoiosVerifier({ fetch: fetchImpl, now: () => (tx.tx_timestamp + 90) * 1000 });
  const found = await koios.incomingPayments(order);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.confirmations, 5);
  await koios.incomingPayments(order);
  assert.deepEqual(calls.map((c) => c.path), ["/tip", "/address_txs", "/tx_info"]);
  assert.equal(calls[1]!.body._after_block_height % 500, 0);
  assert.ok(calls[1]!.body._after_block_height < tx.block_height!);
  assert.deepEqual(calls[2]!.body, { _tx_hashes: [tx.tx_hash], _metadata: true });
  assert.equal(await koios.minPaymentLovelace(), 991_300n);
});

test("feil fra Koios kastes, caches ikke og gir aldri tom liste", async () => {
  let broken = true;
  const { fetchImpl } = mock((path) => (broken && path === "/tip" ? new Response("", { status: 429 }) : undefined));
  const koios = new KoiosVerifier({ fetch: fetchImpl, now: () => (tx.tx_timestamp + 90) * 1000 });
  await assert.rejects(koios.incomingPayments(order), /429/);
  broken = false;
  assert.equal((await koios.incomingPayments(order)).length, 1);
  const missing = new KoiosVerifier({ fetch: mock((path) => (path === "/tx_info" ? [] : undefined)).fetchImpl, now: () => (tx.tx_timestamp + 90) * 1000 });
  await assert.rejects(missing.incomingPayments(order), /manglet/);
});

test("mainnet-Koios og Blockfrost avvises", () => {
  assert.throws(() => new KoiosVerifier({ baseUrl: "https://api.koios.rest/api/v1" }), /Kun Koios Preprod/);
  assert.throws(() => new KoiosVerifier({ baseUrl: "https://cardano-preprod.blockfrost.io/api/v0" }), /Kun Koios Preprod/);
});

test("simuleringen merkes simulated og bekrefter seg over tid", async () => {
  const inner = new FakeVerifier();
  const { pay, time } = setup();
  const sim = new SimulatedVerifier(inner, { blockMs: 1000, now: time.now });
  const o = await pay.createOrder("pdf");
  assert.deepEqual(await sim.incomingPayments(o), []);
  sim.simulate(o);
  time.advance(2000);
  const [p] = await sim.incomingPayments(o);
  assert.equal(p!.confirmations, 3);
  assert.equal(p!.simulated, true);
  assert.equal(inner.calls, 2, "den ekte verifisereren spørres alltid");
});
