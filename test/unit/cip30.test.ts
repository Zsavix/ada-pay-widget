// SIMULERT: mock-lommebok og oppdiktede UTxO-er. Transaksjonene sendes aldri til Preprod.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import CSL from "@emurgo/cardano-serialization-lib-nodejs";
import {
  addWitnesses, buildPayment, Cip30Error, createAdaPayHandler, FALLBACK_PROTOCOL_PARAMS as PARAMS, findWallets,
  parseTxInfo, parseUtxo, payWithWallet, PREPROD_SLOT_OFFSET, transactionId, type Cip30Api, type Cip30ErrorCode, type PaymentRequest,
} from "../../src/sdk/index.js";
import { decode, fromHex, toHex } from "../../src/sdk/cbor.js";
import { ADDRESS, setup } from "../helpers.js";
import { inspect, mockWallet } from "../wallet-mock.js";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const order: PaymentRequest = { recipientAddress: ADDRESS, amountLovelace: "76153846", reference: "AP-0123456789", expiresAt: "2026-12-25T12:15:00.000Z" };
const code = (c: Cip30ErrorCode) => (e: unknown) => e instanceof Cip30Error && e.code === c;

function provider(overrides: Partial<Cip30Api> = {}, balances?: bigint[]) {
  const mock = mockWallet(balances);
  const sent: string[] = [];
  let signed = 0;
  const api: Cip30Api = {
    getNetworkId: async () => 0,
    getUtxos: async () => mock.utxos,
    getChangeAddress: async () => mock.changeAddress,
    signTx: async (tx) => { signed++; return mock.sign(tx); },
    submitTx: async (tx) => { sent.push(tx); return transactionId(tx); },
    ...overrides,
  };
  return { mock, api, sent, signs: () => signed, wallet: { key: "mock", name: "Mock", enable: async () => api } };
}
const pay = (wallet: { key: string; name: string; enable(): Promise<Cip30Api> }) => payWithWallet({ wallet, order, protocolParams: async () => PARAMS, now: () => NOW });

test("[SIMULERT] CIP-30-oppdagelse: navngitte lommebøker, duplikater og generisk provider", () => {
  const enable = async () => ({});
  const found = findWallets({ eternl: { name: "Eternl", enable }, ccvault: { name: "Eternl", enable }, lace: { name: "Lace", enable }, typhon: { enable }, enable, junk: 5, other: { name: "uten enable" } });
  assert.deepEqual(found.map((w) => w.name), ["Eternl", "Lace", "typhon"]);
  assert.deepEqual(findWallets({ enable }).map((w) => w.key), ["cardano"]);
  for (const none of [undefined, null, {}, "x"]) assert.deepEqual(findWallets(none), []);
});

test("[SIMULERT] bygget transaksjon: mottaker, eksakt beløp, veksel, gebyr, TTL og AP-referanse (dekodet med CSL)", async () => {
  const p = provider();
  const { txHash, built } = await pay(p.wallet);
  assert.equal(p.sent.length, 1);
  const tx = inspect(p.sent[0]!, ADDRESS);
  assert.equal(tx.txHash, txHash);
  assert.equal(tx.paid, 76_153_846n);
  assert.deepEqual(tx.message, { msg: ["AP-0123456789"] });
  assert.equal(tx.labels, 1);
  assert.equal(tx.outputs.length, 2);
  assert.equal(tx.outputs[1]!.address().to_hex(), p.mock.changeAddress);
  assert.equal(tx.total + tx.fee, 5_000_000_000n, "inn = ut + gebyr");
  assert.equal(tx.fee, built.fee);
  assert.equal(tx.ttl, BigInt(Date.parse(order.expiresAt) / 1000 - PREPROD_SLOT_OFFSET));
});

test("[SIMULERT] flere UTxO-er, tokens bevares i vekselen, egne tokenfrie velges først", () => {
  const mock = mockWallet([30_000_000n, 40_000_000n]);
  const token = mock.utxo(500_000_000n, 42n);
  const many = buildPayment(order, [...mock.utxos, token], mock.changeAddress, PARAMS);
  const signed = addWitnesses(many, mock.sign(many.unsignedTx));
  const tx = inspect(signed, ADDRESS);
  assert.equal(tx.inputs, 3);
  assert.equal(tx.total + tx.fee, 570_000_000n);
  assert.equal(tx.outputs[1]!.amount().multiasset()!.len(), 1);
  const pure = buildPayment(order, [token, mockWallet([200_000_000n]).utxos[0]!], mock.changeAddress, PARAMS);
  assert.equal(pure.inputs.length, 1);
});

test("[SIMULERT] skript-, datum- og referanseskript-UTxO-er brukes aldri; hovednettadresser stopper alt", () => {
  const mock = mockWallet();
  const input = [new Uint8Array(32), 0n];
  const good = parseUtxo(mock.utxos[0]!)!;
  assert.equal(good.lovelace, 5_000_000_000n);
  const scriptAddress = CSL.EnterpriseAddress.new(0, CSL.Credential.from_scripthash(CSL.ScriptHash.from_bytes(Buffer.alloc(28, 1)))).to_address().to_hex();
  const unit = (address: string) => CSL.TransactionUnspentOutput.new(CSL.TransactionInput.new(CSL.TransactionHash.from_bytes(Buffer.from(input[0] as Uint8Array)), 0), CSL.TransactionOutput.new(CSL.Address.from_hex(address), CSL.Value.new(CSL.BigNum.from_str("9000000000")))).to_hex();
  assert.equal(parseUtxo(unit(scriptAddress)), null);
  assert.throws(() => buildPayment(order, [unit(scriptAddress)], mock.changeAddress, PARAMS), code("insufficient"));
  const mainnet = CSL.EnterpriseAddress.new(1, CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_bytes(Buffer.alloc(28, 2)))).to_address().to_hex();
  assert.throws(() => parseUtxo(unit(mainnet)), code("mainnet"));
  assert.throws(() => buildPayment(order, mock.utxos, mainnet, PARAMS), code("mainnet"));
  assert.throws(() => buildPayment({ ...order, recipientAddress: "addr1qxyz" }, mock.utxos, mock.changeAddress, PARAMS), /Preprod/);
});

test("[SIMULERT] hovednett (networkId 1) avvises før noe bygges, signeres eller sendes", async () => {
  let asked = 0;
  const p = provider({ getNetworkId: async () => 1, getUtxos: async () => { asked++; return []; } });
  await assert.rejects(pay(p.wallet), (e: Cip30Error) => e.code === "mainnet" && e.message === "Lommeboken står på hovednett. Bytt til Preprod-testnett.");
  assert.deepEqual([asked, p.signs(), p.sent.length], [0, 0, 0]);
});

test("[SIMULERT] bytte til hovednett underveis stopper før signering og før sending", async () => {
  for (const [switchAt, signs] of [[2, 0], [3, 1]] as const) {
    let calls = 0;
    const p = provider({ getNetworkId: async () => (++calls >= switchAt ? 1 : 0) });
    await assert.rejects(pay(p.wallet), code("mainnet"));
    assert.deepEqual([p.signs(), p.sent.length], [signs, 0]);
  }
});

test("[SIMULERT] avslått tilgang og signering, lommebokfeil og usikker sending", async () => {
  await assert.rejects(pay({ key: "x", name: "x", enable: async () => { throw { code: -3, info: "refused" }; } }), code("refused"));
  const declined = provider({ signTx: async () => { throw { code: 2, info: "User declined to sign" }; } });
  await assert.rejects(pay(declined.wallet), (e: Cip30Error) => e.code === "declined" && /avslo signeringen/.test(e.message));
  assert.equal(declined.sent.length, 0);
  await assert.rejects(pay(provider({ signTx: async () => "a0" }).wallet), code("wallet"));
  await assert.rejects(pay(provider({ submitTx: async () => { throw { code: 2, info: "node nede" }; } }).wallet), (e: Cip30Error) => e.code === "submit_unknown" && /^[0-9a-f]{64}$/.test(e.txHash!));
});

test("[SIMULERT] for lite tADA, tom lommebok, for liten veksel og utløpt ordre", async () => {
  await assert.rejects(pay(provider({}, [10_000_000n]).wallet), (e: Cip30Error) => e.code === "insufficient" && /For lite tADA/.test(e.message));
  await assert.rejects(pay(provider({ getUtxos: async () => [] }).wallet), code("insufficient"));
  await assert.rejects(pay(provider({ getUtxos: async () => null }).wallet), code("insufficient"));
  // Dekker beløp og gebyr, men vekselen ville blitt under minste utgang: penger gis aldri bort som gebyr.
  await assert.rejects(pay(provider({}, [76_500_000n]).wallet), (e: Cip30Error) => e.code === "insufficient" && /veksel/.test(e.message));
  const p = provider();
  await assert.rejects(payWithWallet({ wallet: p.wallet, order, protocolParams: async () => PARAMS, now: () => Date.parse(order.expiresAt) - 10_000 }), code("expired"));
  assert.equal(p.signs(), 0);
});

test("[SIMULERT] beløp som går nøyaktig opp gir én utgang uten veksel", () => {
  const probe = mockWallet([76_153_846n + 200_000n]);
  let exact: ReturnType<typeof buildPayment> | undefined;
  for (let fee = 160_000n; fee < 180_000n && !exact; fee++) {
    try { exact = buildPayment(order, [probe.utxo(76_153_846n + fee)], probe.changeAddress, PARAMS); } catch { /* ikke nøyaktig */ }
  }
  assert.ok(exact);
  assert.equal(exact.change, 0n);
  assert.equal(inspect(addWitnesses(exact, probe.sign(exact.unsignedTx)), ADDRESS).outputs.length, 1);
});

test("[SIMULERT] CBOR-leseren håndterer indefinite lengder og avviser søppel", () => {
  assert.deepEqual(decode(fromHex("9f0102ff")), [1n, 2n]);
  assert.equal(toHex(decode(fromHex("5f41aa41bbff")) as Uint8Array), "aabb");
  for (const bad of ["", "81", "1f", "0000", "ff"]) assert.throws(() => decode(fromHex(bad)), /CBOR/);
});

test("[SIMULERT] verifisereren kobler den bygde transaksjonen til ordren og godkjenner den", async () => {
  const { pay: adapay, verifier, time } = setup();
  const created = await adapay.createOrder("pdf");
  const mock = mockWallet();
  const built = buildPayment(created, mock.utxos, mock.changeAddress, PARAMS);
  const signed = addWitnesses(built, mock.sign(built.unsignedTx));
  const tx = inspect(signed, created.recipientAddress);
  // Samme vei som Koios-svar: utganger og metadata -> parseTxInfo -> matching.
  verifier.payments = parseTxInfo([{
    tx_hash: tx.txHash, block_height: 100, tx_timestamp: Math.floor(time.now() / 1000),
    outputs: [{ value: tx.paid.toString(), payment_addr: { bech32: created.recipientAddress } }],
    metadata: { "674": tx.message },
  }], created.recipientAddress, 102);
  const paid = await adapay.checkOrder(created.orderId);
  assert.equal(paid.status, "paid");
  assert.equal(paid.txHash, built.txHash);
  assert.ok(paid.receipt);
});

test("[SIMULERT] GET /api/protocol-params: tall fra verifisereren, 503 ved feil, 404 uten støtte", async () => {
  for (const [params, expected] of [[async () => PARAMS, 200], [async () => { throw new Error("nede"); }, 503], [undefined, 404]] as const) {
    const { pay: adapay, verifier } = setup();
    Object.assign(verifier, { protocolParams: params });
    const handler = createAdaPayHandler(adapay);
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const res = await fetch("http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/protocol-params");
    assert.equal(res.status, expected);
    if (expected === 200) assert.deepEqual(await res.json(), { network: "preprod", ...PARAMS });
    server.close();
    server.closeAllConnections();
  }
});
