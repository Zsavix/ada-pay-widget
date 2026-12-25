import type { Order } from "./types.js";
import type { IncomingPayment, PaymentVerifier } from "./verifier.js";
import { SKEW_SECONDS } from "./review.js";
import type { ProtocolParams } from "./cip30.js";

export const KOIOS_PREPROD = "https://preprod.koios.rest/api/v1";

export interface KoiosTip { block_height: number; epoch_no: number; block_time: number }
export interface KoiosEpochParams { epoch_no: number; min_fee_a: number; min_fee_b: number; coins_per_utxo_size: string; max_tx_size: number }
export interface KoiosAddressTx { tx_hash: string; block_height: number; block_time: number }
export interface KoiosTxInfo {
  tx_hash: string;
  block_height: number | null;
  tx_timestamp: number;
  outputs: { value: string; payment_addr: { bech32: string } | null }[];
  metadata?: unknown;
}

/** CIP-20: {"674":{"msg":["..."]}}; etikett 1667 leses på samme måte. Koios har også brukt [{key,json}]-formen. */
export function messagesFrom(metadata: unknown): string[] {
  const label = (key: string): any => {
    if (Array.isArray(metadata)) return metadata.find((m) => String(m?.key) === key)?.json;
    if (metadata && typeof metadata === "object") return (metadata as Record<string, unknown>)[key];
    return undefined;
  };
  return ["674", "1667"].flatMap((key) => {
    const msg = label(key)?.msg;
    return (Array.isArray(msg) ? msg : [msg]).filter((m): m is string => typeof m === "string");
  });
}

export function parseTxInfo(txs: KoiosTxInfo[], address: string, tipHeight: number): IncomingPayment[] {
  const out: IncomingPayment[] = [];
  for (const tx of txs) {
    let sum = 0n;
    for (const o of tx.outputs ?? []) {
      if (o.payment_addr?.bech32 !== address) continue;
      if (!/^\d+$/.test(o.value)) throw new Error("Koios ga ugyldig beløp i " + tx.tx_hash);
      sum += BigInt(o.value);
    }
    if (sum === 0n) continue;
    const confirmations = tx.block_height == null ? 0 : Math.max(0, tipHeight - tx.block_height + 1);
    out.push({ txHash: tx.tx_hash, lovelace: sum, confirmations, blockTime: tx.tx_timestamp, messages: messagesFrom(tx.metadata) });
  }
  return out;
}

export interface KoiosOptions {
  baseUrl?: string;
  apiToken?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Deler svar mellom ordrer og sparer kvoten. */
  cacheMs?: number;
}

export class KoiosVerifier implements PaymentVerifier {
  readonly baseUrl: string;
  #token: string | undefined;
  #fetch: typeof fetch;
  #now: () => number;
  #cacheMs: number;
  #cache = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(options: KoiosOptions = {}) {
    this.baseUrl = (options.baseUrl ?? KOIOS_PREPROD).replace(/\/$/, "");
    const host = new URL(this.baseUrl).hostname;
    if (host !== "preprod.koios.rest" && host !== "127.0.0.1" && host !== "localhost") throw new Error("Kun Koios Preprod er tillatt, fikk " + host);
    this.#token = options.apiToken;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#cacheMs = options.cacheMs ?? 10_000;
  }

  async #request<T>(path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.#token) headers.authorization = "Bearer " + this.#token;
    const res = await this.#fetch(this.baseUrl + path, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12_000) });
    if (!res.ok) throw new Error("Koios " + path.split("?")[0] + " svarte " + res.status);
    return (await res.json()) as T;
  }

  #cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = this.#cache.get(key);
    if (hit && this.#now() - hit.at < ttl) return hit.value as Promise<T>;
    if (this.#cache.size > 2000) this.#cache.clear();
    const value = load();
    this.#cache.set(key, { at: this.#now(), value });
    value.catch(() => this.#cache.delete(key));
    return value;
  }

  tip(): Promise<KoiosTip> {
    return this.#cached("tip", this.#cacheMs, async () => {
      const [tip] = await this.#request<KoiosTip[]>("/tip");
      if (!tip || !(tip.block_height > 0)) throw new Error("Koios ga ugyldig tip");
      return tip;
    });
  }

  epochParams(): Promise<KoiosEpochParams> {
    return this.#cached("params", 3_600_000, async () => {
      const [p] = await this.#request<KoiosEpochParams[]>("/epoch_params?limit=1&order=epoch_no.desc");
      if (!p || !(p.epoch_no > 0)) throw new Error("Koios ga ugyldige protokollparametere");
      return p;
    });
  }

  addressTxs(address: string, afterBlockHeight: number): Promise<KoiosAddressTx[]> {
    return this.#cached("atx:" + address + ":" + afterBlockHeight, this.#cacheMs, () => this.#request<KoiosAddressTx[]>("/address_txs", { _addresses: [address], _after_block_height: afterBlockHeight }));
  }

  txInfo(hashes: string[]): Promise<KoiosTxInfo[]> {
    return this.#cached("info:" + hashes.join(","), this.#cacheMs, () => this.#request<KoiosTxInfo[]>("/tx_info", { _tx_hashes: hashes, _metadata: true }));
  }

  /** (160 + ca. 70 byte for en ren ADA-utgang) x coins_per_utxo_size. */
  async minPaymentLovelace(): Promise<bigint> {
    const perByte = BigInt((await this.epochParams()).coins_per_utxo_size);
    return 230n * perByte;
  }

  async protocolParams(): Promise<ProtocolParams> {
    const p = await this.epochParams();
    const params = { minFeeA: Number(p.min_fee_a), minFeeB: Number(p.min_fee_b), coinsPerUtxoByte: Number(p.coins_per_utxo_size), maxTxSize: Number(p.max_tx_size) };
    if (!Object.values(params).every((v) => Number.isSafeInteger(v) && v > 0)) throw new Error("Koios ga ugyldige protokollparametere");
    return params;
  }

  async incomingPayments(order: Order): Promise<IncomingPayment[]> {
    const tip = await this.tip();
    const since = Math.floor(Date.parse(order.createdAt) / 1000) - SKEW_SECONDS;
    // Blokker kommer aldri tettere enn 1 s, så dette vinduet er alltid stort nok. Rundes ned så ordrer deler cache.
    const after = Math.max(0, Math.floor((tip.block_height - Math.ceil(this.#now() / 1000 - since) - 100) / 500) * 500);
    const txs = await this.addressTxs(order.recipientAddress, after);
    const hashes = txs.filter((t) => t.block_time >= since).map((t) => t.tx_hash).sort();
    const found: IncomingPayment[] = [];
    for (let i = 0; i < hashes.length; i += 40) {
      const chunk = hashes.slice(i, i + 40);
      const info = await this.txInfo(chunk);
      // Manglende svar skal aldri tolkes som "ikke betalt".
      if (info.length !== chunk.length) throw new Error("Koios tx_info manglet transaksjoner");
      found.push(...parseTxInfo(info, order.recipientAddress, tip.block_height));
    }
    return found;
  }
}
