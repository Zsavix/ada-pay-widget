// CIP-30-betaling: bygger en ren ADA-betaling med ordrereferansen i metadata 674.
// Lommeboken signerer og sender. Ingen nøkler finnes her. Ren TS som virker i nettleser og Node.
import { blake2b } from "@noble/hashes/blake2.js";
import { preprodAddressBytes } from "./address.js";
import { CborMap, CborTag, concat, decode, decodeAt, encode, fromHex, toHex, type Cbor } from "./cbor.js";

export interface ProtocolParams {
  minFeeA: number;
  minFeeB: number;
  coinsPerUtxoByte: number;
  maxTxSize: number;
}

/** Bare til tester uten nett. Widgeten bruker alltid ferske tall fra serveren. */
export const FALLBACK_PROTOCOL_PARAMS: ProtocolParams = { minFeeA: 44, minFeeB: 155_381, coinsPerUtxoByte: 4310, maxTxSize: 16_384 };

/** Preprod: slot = unix-sekunder - dette tallet (slot 86400 = 2022-06-21T00:00:00Z). */
export const PREPROD_SLOT_OFFSET = 1_655_683_200;

export interface Cip30Api {
  getNetworkId(): Promise<number>;
  getUtxos(): Promise<string[] | null | undefined>;
  getChangeAddress(): Promise<string>;
  signTx(tx: string, partialSign?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
}
export interface Cip30Wallet { key: string; name: string; enable(): Promise<Cip30Api> }

export type Cip30ErrorCode = "no_wallet" | "mainnet" | "refused" | "declined" | "insufficient" | "expired" | "submit_unknown" | "wallet";

export class Cip30Error extends Error {
  constructor(readonly code: Cip30ErrorCode, message: string, readonly txHash?: string) {
    super(message);
    this.name = "Cip30Error";
  }
}
const MAINNET = "Lommeboken står på hovednett. Bytt til Preprod-testnett.";

/** Alle CIP-30-leverandører i window.cardano (Eternl, Lace, Nami, Vespr, Typhon, Flint, Yoroi, andre). */
export function findWallets(cardano: unknown = (globalThis as { cardano?: unknown }).cardano): Cip30Wallet[] {
  if (!cardano || (typeof cardano !== "object" && typeof cardano !== "function")) return [];
  const found: Cip30Wallet[] = [];
  const add = (key: string, provider: any) => {
    if (!provider || typeof provider.enable !== "function") return;
    const name = typeof provider.name === "string" && provider.name ? provider.name.slice(0, 40) : key;
    if (!found.some((w) => w.name === name)) found.push({ key, name, enable: () => provider.enable() });
  };
  for (const [key, provider] of Object.entries(cardano as Record<string, unknown>)) add(key, provider);
  if (!found.length) add("cardano", cardano);
  return found;
}

interface Asset { policy: Uint8Array; name: Uint8Array; quantity: bigint }
export interface Utxo { txHash: Uint8Array; index: bigint; address: Uint8Array; lovelace: bigint; assets: Asset[] }

/** null for UTxO-er vi ikke skal røre: skript, datum, referanseskript eller Byron. */
export function parseUtxo(hex: string): Utxo | null {
  const unit = decode(fromHex(hex));
  if (!Array.isArray(unit) || unit.length !== 2 || !Array.isArray(unit[0])) throw new Cip30Error("wallet", "Lommeboken ga en UTxO vi ikke kan lese");
  const [input, output] = unit as [Cbor[], Cbor];
  let address: Cbor | undefined, value: Cbor | undefined, extra = false;
  if (Array.isArray(output)) [address, value] = output, extra = output.length > 2;
  else if (output instanceof CborMap) address = output.get(0), value = output.get(1), extra = output.get(2) !== undefined || output.get(3) !== undefined;
  if (!(address instanceof Uint8Array) || !(input[0] instanceof Uint8Array) || input[0].length !== 32 || typeof input[1] !== "bigint") throw new Cip30Error("wallet", "Lommeboken ga en UTxO vi ikke kan lese");
  if ((address[0]! & 0x0f) !== 0) throw new Cip30Error("mainnet", MAINNET);
  const type = address[0]! >> 4;
  // Type 0, 2, 4, 6 har nøkkel som betalingsdel.
  if (extra || ![0, 2, 4, 6].includes(type)) return null;
  let lovelace: Cbor | undefined = value;
  const assets: Asset[] = [];
  if (Array.isArray(value)) {
    lovelace = value[0];
    if (!(value[1] instanceof CborMap)) throw new Cip30Error("wallet", "Ugyldig tokeninnhold i UTxO");
    for (const [policy, names] of value[1].entries) {
      if (!(policy instanceof Uint8Array) || !(names instanceof CborMap)) throw new Cip30Error("wallet", "Ugyldig tokeninnhold i UTxO");
      for (const [name, quantity] of names.entries) assets.push({ policy, name: name as Uint8Array, quantity: quantity as bigint });
    }
  }
  if (typeof lovelace !== "bigint") throw new Cip30Error("wallet", "Ugyldig beløp i UTxO");
  return { txHash: input[0], index: input[1], address, lovelace, assets };
}

function valueOf(lovelace: bigint, assets: Asset[]): Cbor {
  if (!assets.length) return lovelace;
  const policies = new Map<string, { policy: Uint8Array; names: Map<string, { name: Uint8Array; quantity: bigint }> }>();
  for (const a of assets) {
    const p = policies.get(toHex(a.policy)) ?? { policy: a.policy, names: new Map() };
    policies.set(toHex(a.policy), p);
    const n = p.names.get(toHex(a.name)) ?? { name: a.name, quantity: 0n };
    p.names.set(toHex(a.name), { name: a.name, quantity: n.quantity + a.quantity });
  }
  return [lovelace, new CborMap([...policies.values()].map((p) => [p.policy, new CborMap([...p.names.values()].map((n) => [n.name, n.quantity]))]))];
}

/** Minste lovelace en utgang må ha (Babbage/Conway: (160 + størrelse) x coinsPerUtxoByte). */
function minAda(output: Cbor[], params: ProtocolParams): bigint {
  return BigInt(160 + encode(output).length) * BigInt(params.coinsPerUtxoByte);
}

export interface PaymentRequest {
  recipientAddress: string;
  amountLovelace: string;
  reference: string;
  /** ISO-tid. Transaksjonen får TTL, så kjeden avviser den etter fristen. */
  expiresAt: string;
}

export interface BuiltPayment {
  unsignedTx: string;
  fee: bigint;
  change: bigint;
  ttl: bigint;
  inputs: { txHash: string; index: number }[];
  /** Kodet kropp og hjelpedata, gjenbrukes uendret når vitnene settes inn. */
  body: Uint8Array;
  auxiliary: Uint8Array;
  txHash: string;
}

const ada = (v: bigint) => (v / 1_000_000n).toString() + "." + (v % 1_000_000n).toString().padStart(6, "0");

export function buildPayment(request: PaymentRequest, utxoHex: string[], changeAddressHex: string, params: ProtocolParams): BuiltPayment {
  for (const k of ["minFeeA", "minFeeB", "coinsPerUtxoByte", "maxTxSize"] as const) {
    if (!Number.isSafeInteger(params?.[k]) || params[k] <= 0) throw new Cip30Error("wallet", "Ugyldige protokollparametere");
  }
  if (!/^AP-(REFUND-)?[0-9A-F]{10}$/.test(request.reference)) throw new Cip30Error("wallet", "Ugyldig ordrereferanse");
  const amount = BigInt(request.amountLovelace);
  const recipient = preprodAddressBytes(request.recipientAddress);
  const change = fromHex(changeAddressHex);
  if (change.length < 29 || (change[0]! & 0x0f) !== 0) throw new Cip30Error("mainnet", MAINNET);
  const payment: Cbor[] = [recipient, amount];
  if (amount < minAda(payment, params)) throw new Cip30Error("insufficient", "Beløpet er under Cardanos minste utgang");
  const ttl = BigInt(Math.floor(Date.parse(request.expiresAt) / 1000) - PREPROD_SLOT_OFFSET);

  const all = [...new Map(utxoHex.map((h) => parseUtxo(h)).filter((u): u is Utxo => u !== null).map((u) => [toHex(u.txHash) + "#" + u.index, u])).values()];
  const bySize = (a: Utxo, b: Utxo) => (a.lovelace > b.lovelace ? -1 : a.lovelace < b.lovelace ? 1 : 0);
  // Rene ADA-UTxO-er først, så tokens blir liggende i fred når det går.
  const ordered = [...all.filter((u) => !u.assets.length).sort(bySize), ...all.filter((u) => u.assets.length).sort(bySize)];
  const auxiliary = encode(new CborMap([[674n, new CborMap([["msg", [request.reference]]])]]));
  const auxHash = blake2b(auxiliary, { dkLen: 32 });

  const selected: Utxo[] = [];
  let total = 0n;
  for (const utxo of ordered.slice(0, 100)) {
    selected.push(utxo);
    total += utxo.lovelace;
    const assets = selected.flatMap((u) => u.assets);
    // Ett vitne per betalingsnøkkel blant inngangene.
    const signers = new Set(selected.map((u) => toHex(u.address.slice(1, 29)))).size;
    const attempt = (withChange: boolean) => {
      let fee = BigInt(params.minFeeB);
      for (let round = 0; ; round++) {
        const rest = total - amount - fee;
        const outputs: Cbor[] = [payment];
        const changeOutput: Cbor[] = [change, valueOf(rest > 0n ? rest : 0n, assets)];
        if (withChange) outputs.push(changeOutput);
        const body = encode(new CborMap([[0n, selected.map((u) => [u.txHash, u.index])], [1n, outputs], [2n, fee], [3n, ttl], [7n, auxHash]]));
        // [kropp, vitner, gyldig, hjelpedata] + ca. 101 byte per signatur.
        const size = 1 + body.length + 8 + signers * 101 + 1 + auxiliary.length;
        const needed = BigInt(params.minFeeA) * BigInt(size) + BigInt(params.minFeeB) + 2000n;
        if (needed <= fee || round > 4) return { fee, rest, body, size, changeOutput };
        fee = needed;
      }
    };
    let result = attempt(true);
    let ok = result.rest >= minAda(result.changeOutput, params);
    if (!ok && !assets.length) {
      const exact = attempt(false);
      // Uten veksel må summen gå nøyaktig opp; vi gir aldri bort penger som ekstra gebyr.
      if (exact.rest === 0n) result = exact, ok = true;
    }
    if (!ok) continue;
    if (result.size > params.maxTxSize) break;
    return {
      unsignedTx: toHex(concat([Uint8Array.of(0x84), result.body, Uint8Array.of(0xa0, 0xf5), auxiliary])),
      fee: result.fee,
      change: result.rest,
      ttl,
      inputs: selected.map((u) => ({ txHash: toHex(u.txHash), index: Number(u.index) })),
      body: result.body,
      auxiliary,
      txHash: toHex(blake2b(result.body, { dkLen: 32 })),
    };
  }
  const have = ordered.reduce((s, u) => s + u.lovelace, 0n);
  throw new Cip30Error("insufficient", have < amount + BigInt(params.minFeeB)
    ? "For lite tADA i lommeboken. Du har " + ada(have) + " tADA tilgjengelig og trenger " + ada(amount) + " pluss gebyr."
    : "For lite tADA til gebyr og vekslepenger (veksel må være minst ca. 1 tADA). Hent mer tADA fra faucet.");
}

/** Setter lommebokens vitnesett inn i transaksjonen uten å kode kroppen på nytt. */
export function addWitnesses(built: BuiltPayment, witnessSetHex: string): string {
  const witnesses = fromHex(witnessSetHex);
  const set = decode(witnesses);
  let keys = set instanceof CborMap ? set.get(0) : undefined;
  if (keys instanceof CborTag) keys = keys.value;
  if (!Array.isArray(keys) || !keys.length) throw new Cip30Error("wallet", "Lommeboken ga ingen signatur");
  return toHex(concat([Uint8Array.of(0x84), built.body, witnesses, Uint8Array.of(0xf5), built.auxiliary]));
}

/** Kroppens bytes slik de står i en transaksjon; transaksjons-ID er blake2b-256 av dem. */
export function transactionId(txHex: string): string {
  const tx = fromHex(txHex);
  const [, end] = decodeAt(tx, 1);
  return toHex(blake2b(tx.slice(1, end), { dkLen: 32 }));
}

function walletError(e: unknown, stage: "enable" | "sign" | "read"): Cip30Error {
  if (e instanceof Cip30Error) return e;
  const x = e as { code?: number; info?: string; message?: string } | undefined;
  if (stage === "enable" && x?.code === -3) return new Cip30Error("refused", "Du avslo tilgang til lommeboken.");
  if (stage === "sign" && (x?.code === 2 || x?.code === -3 || /declin|reject|cancel|denied/i.test(String(x?.info ?? x?.message ?? "")))) return new Cip30Error("declined", "Du avslo signeringen. Ingenting er sendt.");
  return new Cip30Error("wallet", "Lommeboken svarte med en feil" + (x?.info || x?.message ? ": " + String(x.info ?? x.message).slice(0, 200) : "."));
}

export interface PayOptions {
  wallet: Cip30Wallet;
  order: PaymentRequest;
  protocolParams: () => Promise<ProtocolParams>;
  now?: () => number;
  onStep?: (step: "connecting" | "building" | "signing" | "sending") => void;
  /** Kjøres etter signering, før sending. Kaster den, sendes ingenting. */
  beforeSubmit?: (txHash: string) => Promise<void>;
}

/** Hele flyten. Nettverket sjekkes ved tilkobling, rett før signering og rett før sending. */
export async function payWithWallet({ wallet, order, protocolParams, now = Date.now, onStep, beforeSubmit }: PayOptions): Promise<{ txHash: string; built: BuiltPayment }> {
  const open = () => { if (Date.parse(order.expiresAt) - now() < 30_000) throw new Cip30Error("expired", "Fristen er (nesten) ute. Hent ny pris før du betaler."); };
  open();
  onStep?.("connecting");
  let api: Cip30Api;
  try { api = await wallet.enable(); } catch (e) { throw walletError(e, "enable"); }
  const testnet = async () => { if ((await api.getNetworkId()) !== 0) throw new Cip30Error("mainnet", MAINNET); };
  let built: BuiltPayment, witnesses: string;
  try {
    await testnet();
    onStep?.("building");
    const [utxos, change, params] = await Promise.all([api.getUtxos(), api.getChangeAddress(), protocolParams()]);
    if (!utxos?.length) throw new Cip30Error("insufficient", "Lommeboken har ingen tADA. Hent fra faucet og prøv igjen.");
    built = buildPayment(order, utxos, change, params);
    await testnet();
    open();
  } catch (e) { throw walletError(e, "read"); }
  onStep?.("signing");
  try { witnesses = await api.signTx(built.unsignedTx, false); } catch (e) { throw walletError(e, "sign"); }
  let signed: string;
  try {
    signed = addWitnesses(built, witnesses);
    await testnet();
    open();
  } catch (e) { throw walletError(e, "read"); }
  if (beforeSubmit) {
    await beforeSubmit(built.txHash);
    try { await testnet(); } catch (e) { throw walletError(e, "read"); }
  }
  onStep?.("sending");
  try {
    await api.submitTx(signed);
  } catch (e) {
    const info = (e as { info?: string; message?: string }).info ?? (e as Error).message ?? "ukjent feil";
    throw new Cip30Error("submit_unknown", "Sendingen feilet (" + String(info).slice(0, 200) + "). Sjekk lommeboken før du prøver igjen, så du ikke betaler to ganger.", built.txHash);
  }
  return { txHash: built.txHash, built };
}
