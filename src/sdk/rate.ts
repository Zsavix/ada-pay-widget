import type { RateQuote } from "./types.js";
import { parseRate } from "./money.js";

export interface RateProvider {
  getRate(): Promise<RateQuote>;
}

type Fetch = typeof fetch;

async function getJson(fetchImpl: Fetch, url: string): Promise<any> {
  const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(new URL(url).host + " svarte " + res.status);
  return res.json();
}

/** Tall fra JSON -> ren desimalstreng med 8 desimaler. */
function decimal(value: unknown, what: string): string {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n >= 1e9) throw new Error("Ugyldig kurs fra " + what);
  const s = n.toFixed(8);
  parseRate(s);
  return s;
}

export function coinGeckoRate(fetchImpl: Fetch = fetch, now: () => number = Date.now): RateProvider {
  return {
    async getRate() {
      const body = await getJson(fetchImpl, "https://api.coingecko.com/api/v3/simple/price?ids=cardano&vs_currencies=nok&include_last_updated_at=true&precision=full");
      const updated = Number(body?.cardano?.last_updated_at) * 1000;
      if (!(now() - updated < 15 * 60_000)) throw new Error("CoinGecko-kursen er eldre enn 15 minutter");
      return { adaNok: decimal(body?.cardano?.nok, "CoinGecko"), source: "CoinGecko (cardano/nok)", fetchedAt: new Date(now()).toISOString() };
    },
  };
}

export function krakenEcbRate(fetchImpl: Fetch = fetch, now: () => number = Date.now): RateProvider {
  return {
    async getRate() {
      const [kraken, ecb] = await Promise.all([
        getJson(fetchImpl, "https://api.kraken.com/0/public/Ticker?pair=ADAEUR"),
        getJson(fetchImpl, "https://api.frankfurter.dev/v1/latest?from=EUR&to=NOK"),
      ]);
      const adaEur = Number(decimal(kraken?.result?.ADAEUR?.c?.[0], "Kraken"));
      const eurNok = Number(decimal(ecb?.rates?.NOK, "ECB"));
      return { adaNok: decimal(adaEur * eurNok, "Kraken x ECB"), source: "Kraken ADA/EUR x ECB EUR/NOK (" + String(ecb.date) + ", frankfurter.dev)", fetchedAt: new Date(now()).toISOString() };
    },
  };
}

/** Prøver kildene i rekkefølge og husker svaret kort. Gammel kurs brukes aldri etter at cachen er utløpt. */
export function cachedRate(providers: RateProvider[] = [coinGeckoRate(), krakenEcbRate()], ttlMs = 60_000, now: () => number = Date.now): RateProvider {
  let cache: { quote: RateQuote; at: number } | undefined;
  let inflight: Promise<RateQuote> | undefined;
  async function load(): Promise<RateQuote> {
    const errors: string[] = [];
    for (const p of providers) {
      try {
        const quote = await p.getRate();
        cache = { quote, at: now() };
        return quote;
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    throw new Error("Ingen kurskilde svarte: " + errors.join("; "));
  }
  return {
    async getRate() {
      if (cache && now() - cache.at < ttlMs) return cache.quote;
      inflight ??= load().finally(() => { inflight = undefined; });
      return inflight;
    },
  };
}
