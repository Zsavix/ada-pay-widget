// Demo-serveren slik simulert E2E skal kjøre den: lokal falsk Koios, fast testkurs og ingen nett.
// Ekte Koios og ekte kurskilder testes bare i test/preprod.
import "./net-guard.js";
import { createServer } from "node:http";
import { startDemo as startRealDemo, type DemoOptions } from "../../demo/app.js";
import type { RateProvider } from "../../src/sdk/index.js";
import { FALLBACK_PROTOCOL_PARAMS as P } from "../../src/sdk/cip30.js";

/** Chrome slår ikke opp andre navn enn loopback og bruker ingen proxy. */
export const CHROME_ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost", "--no-proxy-server", "--disable-background-networking"];

const testRate: RateProvider = { getRate: async () => ({ adaNok: "3.00000000", source: "SIMULERT testkurs", fetchedAt: new Date().toISOString() }) };

/** Tom kjede med ekte svarformat. Betalinger legges inn av testene via SimulatedVerifier. */
async function fakeKoios() {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    requests.push(path);
    const body = path === "/tip" ? [{ block_height: 4_000_000, epoch_no: 250, block_time: Math.floor(Date.now() / 1000) }]
      : path === "/epoch_params" ? [{ epoch_no: 250, min_fee_a: P.minFeeA, min_fee_b: P.minFeeB, coins_per_utxo_size: String(P.coinsPerUtxoByte), max_tx_size: P.maxTxSize }]
      : path === "/address_txs" || path === "/tx_info" ? []
      : undefined;
    req.resume();
    req.on("end", () => res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body ?? { error: "ukjent sti" })));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return {
    url: "http://127.0.0.1:" + (server.address() as { port: number }).port,
    requests,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

export async function startDemo(options: DemoOptions) {
  const koios = await fakeKoios();
  try {
    const demo = await startRealDemo({ rates: testRate, ...options, env: { ...options.env, KOIOS_URL: koios.url } });
    return { ...demo, koiosRequests: koios.requests, close: async () => { await demo.close(); await koios.close(); } };
  } catch (e) {
    await koios.close();
    throw e;
  }
}
